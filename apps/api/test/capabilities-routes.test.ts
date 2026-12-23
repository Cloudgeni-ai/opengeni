import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { signDelegatedAccessToken } from "@opengeni/contracts";
import {
  bootstrapWorkspace,
  upsertCapabilityCatalogItem,
  enableCapabilityInstallation,
  listConnectorToolPermissionPolicies,
  createDb,
  deleteWorkspace,
  encryptEnvironmentValue,
  type DbClient,
} from "@opengeni/db";
import {
  clearSubscriptionCoreCodexApps,
  designateSubscriptionCoreCodexApps,
  connectSubscriptionCoreCodexConnection,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { startTestMcpServer } from "@opengeni/testing/mcp";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";

import type { ApiRouteDeps } from "@opengeni/core";
import { getCapabilityCatalogItem } from "@opengeni/db";
import { registerCatalogAssetRoutes } from "../src/routes/catalog-assets";
import { registerCapabilityRoutes } from "../src/routes/capabilities";

const DELEGATION_SECRET = "codex-apps-capabilities-route-secret";
const encryptionKey = Buffer.alloc(32, 37);

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let app: Hono | null = null;
let workspaceId = "";
let accountId = "";
let subjectId = "";
let designationVersion = 0;
let available = true;
const settings = testSettings({
  codexConnectedAppsEnabled: true,
  delegationSecret: DELEGATION_SECRET,
  environmentsEncryptionKey: encryptionKey.toString("base64"),
});

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-capabilities-codex-apps");
  if (!shared) {
    available = false;
    return;
  }
  client = createDb(shared.appUrl);
  subjectId = `user:codex-apps-${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `api-capabilities-account-${crypto.randomUUID()}`,
    accountName: "Codex Apps capabilities account",
    workspaceExternalSource: "test",
    workspaceExternalId: `api-capabilities-workspace-${crypto.randomUUID()}`,
    workspaceName: "Codex Apps capabilities workspace",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  workspaceId = grant.workspaceId;
  accountId = grant.accountId;
  // Retain the seeded core gate: the capability projection uses core Apps.
  const [personal] = await shared.admin`insert into workspaces(account_id, name)
    values (${accountId}, 'Fixture owner Personal') returning id`;
  await shared.admin`insert into organization_memberships
    (account_id, subject_id, role, status, personal_workspace_id)
    values (${accountId}, ${subjectId}, 'owner', 'active', ${personal!.id})
    on conflict (account_id, subject_id) do nothing`;
  await shared.admin`
    update workspace_memberships
    set permissions = '["workspace:read", "workspace:admin", "connections:write", "capabilities:manage"]'::jsonb
    where workspace_id = ${workspaceId} and subject_id = ${subjectId}`;
  app = new Hono();
  registerCapabilityRoutes(app, { db: client.db, settings } as ApiRouteDeps);
}, 180_000);

afterAll(async () => {
  if (client && workspaceId) await deleteWorkspace(client.db, workspaceId).catch(() => undefined);
  await client?.close();
  await shared?.release();
}, 60_000);

async function request(): Promise<Response> {
  const bearer = await signDelegatedAccessToken(DELEGATION_SECRET, {
    accountId,
    workspaceId,
    subjectId,
    principalKind: "human_session",
    permissions: ["workspace:read"],
    exp: Math.floor(Date.now() / 1_000) + 3_600,
  });
  return await app!.request(`http://x/v1/workspaces/${workspaceId}/capabilities`, {
    headers: { authorization: `Bearer ${bearer}` },
  });
}

describe("public MCP registry search setting", () => {
  test("turned off, the search answers an empty list and makes no outbound request", async () => {
    if (!available || !client) return;
    const offApp = new Hono();
    registerCapabilityRoutes(offApp, {
      db: client.db,
      settings: { ...settings, mcpRegistryDiscoveryEnabled: false },
    } as ApiRouteDeps);
    const bearer = await signDelegatedAccessToken(DELEGATION_SECRET, {
      accountId,
      workspaceId,
      subjectId,
      principalKind: "human_session",
      permissions: ["workspace:read"],
      exp: Math.floor(Date.now() / 1_000) + 3_600,
    });
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      requests.push(String(input instanceof Request ? input.url : input));
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;
    try {
      const response = await offApp.request(
        `http://x/v1/workspaces/${workspaceId}/capabilities/discovery/mcp-registry?query=github&limit=5`,
        { headers: { authorization: `Bearer ${bearer}` } },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        items: [],
        source: "official_mcp_registry",
        sourceUrl: "https://registry.modelcontextprotocol.io",
      });
      // The stored catalog still answers.
      const catalog = await offApp.request(`http://x/v1/workspaces/${workspaceId}/capabilities`, {
        headers: { authorization: `Bearer ${bearer}` },
      });
      expect(catalog.status).toBe(200);
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(requests).toEqual([]);
  });
});

describe("Codex Apps capability catalog API", () => {
  test("projects designated Apps as an enabled selectable MCP server", async () => {
    if (!available || !client) return;
    const credential = await connectSubscriptionCoreCodexConnection(client.db, {
      accountId,
      workspaceId,
      credentialEncrypted: encryptEnvironmentValue(
        encryptionKey,
        JSON.stringify({ access_token: "access", refresh_token: "refresh", id_token: "id" }),
      ),
      providerAccountId: `codex-apps-${crypto.randomUUID()}`,
      providerSubjectId: subjectId,
      accountEmail: null,
      label: null,
      planType: "pro",
      isFedramp: false,
      expiresAt: new Date(Date.now() + 60 * 60_000),
      lastRefreshAt: new Date(),
      subjectId,
    });
    if (credential.kind !== "connected") throw new Error(`fixture refused: ${credential.reason}`);
    const designation = await designateSubscriptionCoreCodexApps(client.db, {
      accountId,
      workspaceId,
      connectionId: credential.id,
      subjectId,
      expectedVersion: 0,
    });
    expect(designation).toMatchObject({ kind: "updated" });
    if (designation.kind !== "updated") throw new Error("fixture designation refused");
    designationVersion = designation.version;

    const response = await request();
    expect(response.status).toBe(200);
    const item = (await response.json()).items.find(
      (candidate: { id: string }) => candidate.id === "mcp:codex_apps",
    );
    expect(item).toMatchObject({
      name: "Codex Apps",
      surfaceType: "codex_apps",
      enabled: true,
      runtime: { available: true, mcpServerId: "codex_apps" },
    });
  });

  test("keeps the Apps item visible but unavailable after designation is cleared", async () => {
    if (!available || !client) return;
    expect(
      await clearSubscriptionCoreCodexApps(client.db, {
        accountId,
        workspaceId,
        subjectId,
        expectedVersion: designationVersion,
      }),
    ).toMatchObject({ kind: "updated", credentialId: null });

    const response = await request();
    expect(response.status).toBe(200);
    const item = (await response.json()).items.find(
      (candidate: { id: string }) => candidate.id === "mcp:codex_apps",
    );
    expect(item).toMatchObject({
      name: "Codex Apps",
      surfaceType: "codex_apps",
      enabled: false,
      runtime: { available: false },
    });
    expect(item.runtime.mcpServerId).toBeUndefined();
  });
});

describe("connector tool permissions API", () => {
  test("discovers MCP annotations and persists scoped defaults and overrides without executing tools", async () => {
    if (!available || !client) return;
    let invocations = 0;
    let advertiseWildcard = false;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        if (req.method !== "POST") return new Response(null, { status: 405 });
        const body = (await req.json()) as { id?: string | number; method: string };
        if (body.id === undefined) return new Response(null, { status: 202 });
        // A 2025-era server: the 2026-07-28 era probe is an unknown method.
        if (body.method === "server/discover") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32601, message: "Method not found" },
          });
        }
        const result =
          body.method === "initialize"
            ? {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "permissions-fixture", version: "1" },
              }
            : body.method === "tools/list"
              ? {
                  tools: [
                    {
                      name: "read_item",
                      title: "Read item",
                      inputSchema: { type: "object" },
                      annotations: { readOnlyHint: true },
                    },
                    {
                      name: "delete_item",
                      title: "Delete item",
                      inputSchema: { type: "object" },
                      annotations: { readOnlyHint: true, destructiveHint: true },
                    },
                    { name: "unknown_action", inputSchema: { type: "object" } },
                    ...(advertiseWildcard
                      ? [
                          {
                            name: " * ",
                            inputSchema: { type: "object" },
                            annotations: { readOnlyHint: true },
                          },
                        ]
                      : []),
                  ],
                }
              : (++invocations, { content: [{ type: "text", text: "executed" }] });
        return Response.json({ jsonrpc: "2.0", id: body.id, result });
      },
    });
    const capabilityId = `mcp:permissions-${crypto.randomUUID()}`;
    const serverId = `permissions_${crypto.randomUUID().replaceAll("-", "")}`;
    try {
      await upsertCapabilityCatalogItem(client.db, {
        accountId,
        workspaceId,
        id: capabilityId,
        kind: "mcp",
        source: "manual",
        name: "Permission fixture",
        description: null,
        category: "custom",
        tags: [],
        homepageUrl: null,
        endpointUrl: `http://127.0.0.1:${server.port}/mcp`,
        installUrl: null,
        authModel: null,
        metadata: { mcpServerId: serverId },
      });
      await enableCapabilityInstallation(client.db, {
        accountId,
        workspaceId,
        capabilityId,
        kind: "mcp",
        config: {},
        metadata: {
          mcpConnectivity: { status: "ok", checkedAt: new Date().toISOString(), toolCount: 3 },
        },
      });
      const bearer = await signDelegatedAccessToken(DELEGATION_SECRET, {
        accountId,
        workspaceId,
        subjectId,
        principalKind: "human_session",
        permissions: ["workspace:read", "capabilities:manage"],
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      const path = `http://x/v1/workspaces/${workspaceId}/capabilities/${encodeURIComponent(capabilityId)}/tool-permissions`;
      const headers = { authorization: `Bearer ${bearer}`, "content-type": "application/json" };
      const first = await app!.request(path, { headers });
      expect(first.status).toBe(200);
      const initial = await first.json();
      expect(initial.discoveryError).toBeNull();
      expect(
        initial.tools.map((tool: { name: string; group: string }) => [tool.name, tool.group]),
      ).toEqual([
        ["read_item", "read"],
        ["delete_item", "write"],
        ["unknown_action", "other"],
      ]);
      expect(initial.connectionId).toMatch(/^session-mcp:/);
      const write = (
        target: { target: "default" } | { target: "tools"; toolNames: string[] },
        permission: string,
        connectionId = initial.connectionId,
      ) =>
        app!.request(path, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ connectionId, ...target, permission }),
        });
      expect((await write({ target: "default" }, "ask")).status).toBe(200);
      expect((await write({ target: "tools", toolNames: ["read_item"] }, "allow")).status).toBe(
        200,
      );
      expect((await write({ target: "tools", toolNames: ["delete_item"] }, "block")).status).toBe(
        200,
      );
      expect(
        (await write({ target: "tools", toolNames: ["read_item"] }, "block", "different-account"))
          .status,
      ).toBe(409);
      const saved = await (await app!.request(path, { headers })).json();
      expect(saved.defaultPermission).toBe("ask");
      expect(saved.tools.map((tool: { permission: string }) => tool.permission)).toEqual([
        "allow",
        "block",
        "ask",
      ]);
      const policies = await listConnectorToolPermissionPolicies(client.db, {
        accountId,
        workspaceId,
        connectionId: initial.connectionId,
      });
      expect(policies).toHaveLength(3);
      advertiseWildcard = true;
      const wildcardCatalog = await (await app!.request(path, { headers })).json();
      expect(wildcardCatalog.discoveryError).toContain("reserved or whitespace-padded tool name");
      expect(wildcardCatalog.tools.map((tool: { name: string }) => tool.name)).toEqual([
        "read_item",
        "delete_item",
        "unknown_action",
      ]);
      expect((await write({ target: "tools", toolNames: ["*"] }, "allow")).status).toBe(400);
      expect((await write({ target: "tools", toolNames: [" * "] }, "allow")).status).toBe(400);
      expect((await write({ target: "tools", toolNames: [" read_item "] }, "allow")).status).toBe(
        400,
      );
      expect(
        (await write({ target: "tools", toolNames: ["read_item", "*"] }, "allow")).status,
      ).toBe(400);
      const afterRejectedWildcard = await (await app!.request(path, { headers })).json();
      expect(afterRejectedWildcard.defaultPermission).toBe("ask");
      expect(afterRejectedWildcard.tools).toEqual(saved.tools);
      expect(
        await listConnectorToolPermissionPolicies(client.db, {
          accountId,
          workspaceId,
          connectionId: initial.connectionId,
        }),
      ).toEqual(policies);
      const reader = await signDelegatedAccessToken(DELEGATION_SECRET, {
        accountId,
        workspaceId,
        subjectId,
        principalKind: "human_session",
        permissions: ["workspace:read"],
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      expect(
        (
          await app!.request(path, {
            method: "PATCH",
            headers: { ...headers, authorization: `Bearer ${reader}` },
            body: JSON.stringify({
              connectionId: initial.connectionId,
              target: "default",
              permission: "allow",
            }),
          })
        ).status,
      ).toBe(403);
      const service = await signDelegatedAccessToken(DELEGATION_SECRET, {
        accountId,
        workspaceId,
        subjectId,
        principalKind: "service",
        permissions: ["workspace:read", "capabilities:manage"],
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      expect(
        (
          await app!.request(path, {
            method: "PATCH",
            headers: { ...headers, authorization: `Bearer ${service}` },
            body: JSON.stringify({
              connectionId: initial.connectionId,
              target: "default",
              permission: "allow",
            }),
          })
        ).status,
      ).toBe(403);
      expect(invocations).toBe(0);
    } finally {
      await server.stop(true);
    }
  }, 60_000);
});

describe("connected MCP server icons", () => {
  test("enabling a custom MCP server stores its advertised icon as the item's logo", async () => {
    if (!available || !client) return;
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"><rect/></svg>';
    const mcp = startTestMcpServer({
      serverIcons: [
        // Unreachable https icons rank below the vector; the data URI wins.
        { src: "https://icons.invalid/logo.png", sizes: ["16x16"] },
        {
          src: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`,
          mimeType: "image/svg+xml",
        },
      ],
    });
    const objects = new Map<string, Uint8Array>();
    const objectStorage = {
      putObject: async (input: { key: string; body: Uint8Array }) => {
        objects.set(input.key, input.body.slice());
      },
      getObjectBytes: async (key: string) => {
        const bytes = objects.get(key);
        return bytes ? { bytes, contentType: "application/octet-stream" } : null;
      },
    } as unknown as ApiRouteDeps["objectStorage"];
    const iconSettings = { ...settings, integrationsEnabled: true };
    const iconApp = new Hono();
    registerCapabilityRoutes(iconApp, {
      db: client.db,
      settings: iconSettings,
      objectStorage,
    } as ApiRouteDeps);
    registerCatalogAssetRoutes(iconApp, { settings: iconSettings, objectStorage } as ApiRouteDeps);
    const capabilityId = `mcp:icons-${crypto.randomUUID()}`;
    const item = {
      accountId,
      workspaceId,
      id: capabilityId,
      kind: "mcp" as const,
      source: "manual",
      name: "Icon fixture",
      description: null,
      category: "custom",
      tags: [],
      homepageUrl: null,
      endpointUrl: mcp.url,
      installUrl: null,
      authModel: null,
      metadata: { mcpServerId: `icons_${crypto.randomUUID().replaceAll("-", "")}` },
    };
    try {
      await upsertCapabilityCatalogItem(client.db, item);
      const bearer = await signDelegatedAccessToken(DELEGATION_SECRET, {
        accountId,
        workspaceId,
        subjectId,
        principalKind: "human_session",
        permissions: ["workspace:read", "capabilities:manage"],
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      const enabled = await iconApp.request(
        `http://x/v1/workspaces/${workspaceId}/capabilities/${encodeURIComponent(capabilityId)}/enable`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
          body: JSON.stringify({ config: {}, metadata: {} }),
        },
      );
      expect(enabled.status, await enabled.clone().text()).toBe(201);
      const stored = await getCapabilityCatalogItem(client.db, workspaceId, capabilityId);
      const logoAssetPath = stored?.logoAssetPath ?? "";
      expect(logoAssetPath).toMatch(/^catalog-assets\/mcp-icons\/127\.0\.0\.1\/[0-9a-f]{24}\.svg$/);

      const served = await iconApp.request(`http://x/v1/${logoAssetPath}`);
      expect(served.status).toBe(200);
      expect(served.headers.get("content-type")).toBe("image/svg+xml");
      expect(await served.text()).toBe(svg);

      // Editing the item (as setup does on every save) keeps the server's logo.
      await upsertCapabilityCatalogItem(client.db, { ...item, name: "Icon fixture renamed" });
      expect(
        (await getCapabilityCatalogItem(client.db, workspaceId, capabilityId))?.logoAssetPath,
      ).toBe(logoAssetPath);
    } finally {
      mcp.close();
    }
  }, 60_000);
});

describe("Plugin discovery API", () => {
  async function requestPlugins(target: Hono, search: string) {
    const bearer = await signDelegatedAccessToken(DELEGATION_SECRET, {
      accountId,
      workspaceId,
      subjectId,
      principalKind: "human_session",
      permissions: ["workspace:read"],
      exp: Math.floor(Date.now() / 1_000) + 3_600,
    });
    return await target.request(
      `http://x/v1/workspaces/${workspaceId}/capabilities/discovery/plugins?${search}`,
      { headers: { authorization: `Bearer ${bearer}` } },
    );
  }

  async function discover(target: Hono, query: string) {
    const response = await requestPlugins(target, `query=${encodeURIComponent(query)}`);
    expect(response.status).toBe(200);
    return ((await response.json()) as { items: { id: string }[] }).items.map((item) => item.id);
  }

  test("an offset out of range is refused, not a server error", async () => {
    if (!available || !client) return;
    for (const offset of ["-1", "10001", "abc"]) {
      const response = await requestPlugins(app!, `offset=${offset}`);
      expect({ offset, status: response.status }).toEqual({ offset, status: 400 });
    }
    expect((await requestPlugins(app!, "offset=0")).status).toBe(200);
  }, 60_000);

  test("without public Skill sources, plugins that import Skills are not offered", async () => {
    if (!available || !client) return;
    expect(await discover(app!, "sentry")).toContain("anthropic:sentry");
    expect(await discover(app!, "gmail")).toContain("openai:gmail");

    const off = new Hono();
    registerCapabilityRoutes(off, {
      db: client.db,
      settings: { ...settings, publicSkillSourcesEnabled: false },
    } as ApiRouteDeps);
    expect(await discover(off, "sentry")).not.toContain("anthropic:sentry");
    // A plugin with only MCP servers installs without them.
    expect(await discover(off, "gmail")).toContain("openai:gmail");
  }, 60_000);
});
