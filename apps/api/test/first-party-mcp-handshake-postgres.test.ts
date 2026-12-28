import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  signDelegatedAccessToken,
  type AccessGrant,
  type SessionAuthorizationPort,
} from "@opengeni/contracts";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import {
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  type Database,
} from "@opengeni/db";
import * as schema from "@opengeni/db/schema";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createApp } from "../src/app";
import { buildOpenGeniMcpServer, isOpenGeniMcpProtocolOnlyMessage } from "../src/mcp/server";

// Every first-party MCP POST used to pay the whole tool-surface setup: session
// authorization, the learning policy, the workspace, its model catalog, Memory
// scope and admin access (about forty statements). A client connect is three
// POSTs (initialize, notifications/initialized, tools/list), so the two
// handshakes now prove only that the caller is the live attempt and answer
// exactly what the full server would.

const SECRET = "first-party-mcp-handshake-secret";
const initialize = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "handshake-test", version: "1" },
  },
};
const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };
const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
const listTools = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let traced: ReturnType<typeof postgres>;
let pooled: ReturnType<typeof postgres>;
const statements: string[] = [];
// Transactions open at once on the pooled client, and the most seen together.
let openTransactions = 0;
let mostOpenTransactions = 0;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("first-party-mcp-handshake");
  if (!acquired) throw new Error("First-party MCP handshake tests require PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl);
  traced = postgres(shared.appUrl, {
    max: 1,
    prepare: false,
    debug: (_connection, query) => {
      statements.push(query.trim().split(/\s+/).slice(0, 2).join(" ").toLowerCase());
    },
  });
  await traced`select 1`;
  pooled = postgres(shared.appUrl, {
    max: 8,
    prepare: false,
    debug: (_connection, query) => {
      const statement = query.trim().split(/\s+/).slice(0, 2).join(" ").toLowerCase();
      statements.push(statement);
      if (statement === "begin") {
        openTransactions += 1;
        mostOpenTransactions = Math.max(mostOpenTransactions, openTransactions);
      }
      if (statement === "commit" || statement === "rollback") openTransactions -= 1;
    },
  });
  await pooled`select 1`;
}, 180_000);

afterAll(async () => {
  await traced?.end();
  await pooled?.end();
  await client?.close();
  await shared?.release();
}, 60_000);

function mcpRequest(url: string, body: unknown, authorization?: string): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(authorization ? { authorization } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function fixture(
  options: {
    pooled?: boolean;
    sessionAuthorization?: SessionAuthorizationPort;
    metadata?: Record<string, unknown>;
  } = {},
) {
  const settings = testSettings({
    productAccessMode: "managed",
    delegationSecret: SECRET,
    environmentsEncryptionKey: Buffer.alloc(32, 41).toString("base64"),
    sandboxBackend: "none",
  });
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "mcp-handshake",
    accountExternalId: `account-${suffix}`,
    accountName: "MCP handshake",
    workspaceExternalSource: "mcp-handshake",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "MCP handshake",
    subjectId: `user:${suffix}`,
  });
  const owner = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: owner.accountId,
    workspaceId: owner.workspaceId,
    initialMessage: "handshake",
    resources: [],
    tools: [],
    metadata: options.metadata ?? {},
    model: settings.openaiModel,
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    firstPartyMcpTools: [...DEFAULT_FIRST_PARTY_MCP_TOOLS],
    firstPartyMcpPermissions: null,
    createdBy: { kind: "subject", subjectId: owner.subjectId, label: "Handshake" },
    createdByContext: {},
  });
  const started = await initializeSessionStartAtomically(client.db, {
    accountId: owner.accountId,
    workspaceId: owner.workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
    goal: null,
  });
  if (!started.turn) throw new Error("fixture session did not create an initial turn");
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, owner.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("fixture attempt was not claimed");
  const metadata = {
    sessionId: session.id,
    turnId: claimed.turn.id,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
    firstPartyMcpTools: [...DEFAULT_FIRST_PARTY_MCP_TOOLS],
  };
  const bearer = async (overrides: Partial<typeof metadata> = {}) =>
    `Bearer ${await signDelegatedAccessToken(SECRET, {
      accountId: owner.accountId,
      workspaceId: owner.workspaceId,
      subjectId: "worker:first-party-mcp",
      permissions: [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS],
      principalKind: "agent_attempt",
      ...metadata,
      ...overrides,
      exp: Math.floor(Date.now() / 1000) + 3_600,
    })}`;
  const grant: AccessGrant = {
    accountId: owner.accountId,
    workspaceId: owner.workspaceId,
    subjectId: "worker:first-party-mcp",
    permissions: [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS],
    principalKind: "agent_attempt",
    metadata,
  };
  const app = createApp({
    settings,
    db: drizzle(options.pooled ? pooled : traced, { schema }) as unknown as Database,
    bus: new MemoryEventBus(),
    workflowClient: {} as SessionWorkflowClient,
    sessionAuthorization: options.sessionAuthorization ?? null,
  });
  const url = `http://127.0.0.1:8000/v1/workspaces/${owner.workspaceId}/mcp`;
  const post = async (body: unknown, authorization: string) => {
    statements.length = 0;
    openTransactions = 0;
    mostOpenTransactions = 0;
    const response = await app.request(mcpRequest(url, body, authorization));
    const text = await response.text();
    return {
      status: response.status,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
      statements: [...statements],
      mostOpenTransactions,
    };
  };
  return { settings, grant, bearer, post, sessionId: session.id };
}

describe("first-party MCP handshakes", () => {
  test("initialize answers exactly what the full tool server answers", async () => {
    const { settings, grant, bearer, post } = await fixture();
    const viaRoute = await post(initialize, await bearer());
    expect(viaRoute.status).toBe(200);

    const deps = {
      settings,
      db: {},
      bus: new MemoryEventBus(),
    } as unknown as ApiRouteDeps;
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    const full = buildOpenGeniMcpServer(deps, grant, { requestOrigin: "http://127.0.0.1:8000" });
    await full.connect(transport);
    const direct = (await (
      await transport.handleRequest(mcpRequest("http://127.0.0.1:8000/mcp", initialize))
    ).json()) as Record<string, unknown>;
    await full.close();

    expect(viaRoute.body).toEqual(direct);
    expect(direct).toMatchObject({
      result: { serverInfo: { name: "opengeni" }, capabilities: { tools: { listChanged: true } } },
    });
  });

  test("handshakes cost one live-attempt read; tools/list still builds the full surface", async () => {
    const { bearer, post } = await fixture();
    const authorization = await bearer();
    const oneRead = ["begin", "with parent", "select anchor.ordinality", "commit"];

    const init = await post(initialize, authorization);
    expect(init.status).toBe(200);
    expect(init.statements).toEqual(oneRead);

    const notified = await post(initialized, authorization);
    expect(notified.status).toBe(202);
    expect(notified.statements).toEqual(oneRead);

    const pinged = await post(ping, authorization);
    expect(pinged.status).toBe(200);
    expect(pinged.body).toMatchObject({ result: {} });
    expect(pinged.statements).toEqual(oneRead);

    const listed = await post(listTools, authorization);
    expect(listed.status).toBe(200);
    const tools = (listed.body!.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.length).toBeGreaterThan(10);
    expect(tools.some((tool) => tool.name.startsWith("__opengeni_"))).toBe(false);
  });

  test("a handshake from an attempt that is no longer live is refused like any other call", async () => {
    const { bearer, post } = await fixture();
    const stale = await bearer({ attemptId: crypto.randomUUID() });

    const init = await post(initialize, stale);
    const listed = await post(listTools, stale);
    expect(init.status).toBe(403);
    expect(listed.status).toBe(403);
    const withoutRequestId = (body: Record<string, unknown> | null) => {
      const error = { ...(body?.error as Record<string, unknown>) };
      delete error.requestId;
      return error;
    };
    expect(withoutRequestId(init.body)).toEqual(withoutRequestId(listed.body));
    expect(withoutRequestId(init.body)).toMatchObject({
      details: { code: "agent_attempt_caller_stale" },
    });

    const notified = await post(initialized, stale);
    expect(notified.status).toBe(403);
  });
});

describe("first-party MCP tool listing", () => {
  test("tools/list reads its tool surface together, alongside the bound-session check", async () => {
    const { bearer, post } = await fixture({ pooled: true });
    const authorization = await bearer();
    await post(listTools, authorization);

    const listed = await post(listTools, authorization);
    expect(listed.status).toBe(200);
    const tools = (listed.body!.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.length).toBeGreaterThan(10);
    // The liveness check and the learning policy are read together, then the
    // bound-session check, model catalog and admin access. Legacy Memory
    // settings and selectors no longer contribute to the tool surface.
    // Whether a Slack bot is available is one more parallel read (one
    // statement in its own transaction), since the bot tools follow it.
    expect(listed.mostOpenTransactions).toBeGreaterThanOrEqual(3);
    expect(listed.statements.length).toBeLessThanOrEqual(29);
  });

  test("a refused bound-session check still refuses tools/list after the surface reads", async () => {
    const decisions: string[] = [];
    // The attempt is live, so only the bound-session check (here, the host's
    // own decision) can refuse it.
    const { bearer, post } = await fixture({
      pooled: true,
      sessionAuthorization: {
        authorizeSession: async (input) => {
          decisions.push(input.operation);
          return { allowed: false, reason: "forbidden" };
        },
        resolveListScope: async () => ({ kind: "all" }),
      },
    });

    const listed = await post(listTools, await bearer());
    expect(decisions).toEqual(["session.first_party_mcp.call"]);
    expect(listed.status).toBe(404);
    expect(JSON.stringify(listed.body)).not.toContain('"tools"');
  });

  test("only a ready-made agent's setup chat lists and runs its plan tool", async () => {
    const toolNames = (body: Record<string, unknown> | null) =>
      (body!.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name);
    const savePlan = {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "agent_setup_plan_save", arguments: { plan: "  Triage new issues.  " } },
    };
    const choice = { when: { kind: "manual" }, tools: [] };

    const setup = await fixture({
      metadata: { agentSetup: { v: 1, templateKey: "triage", choice } },
    });
    const setupAuth = await setup.bearer();
    const setupTools = toolNames((await setup.post(listTools, setupAuth)).body);
    expect(setupTools).toContain("agent_setup_plan_save");
    const saved = await setup.post(savePlan, setupAuth);
    expect(saved.status).toBe(200);
    const result = saved.body!.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError ?? false, JSON.stringify(result)).toBe(false);
    expect(JSON.parse(result.content[0]!.text)).toEqual({
      plan: "Triage new issues.",
      revision: 1,
    });
    const [row] = await shared.admin<{ plan: string }[]>`
      select metadata -> 'agentSetup' ->> 'plan' as plan from sessions where id = ${setup.sessionId}`;
    expect(row?.plan).toBe("Triage new issues.");

    for (const metadata of [{}, { agentSetup: { v: 1, describe: "An agent", choice } }]) {
      const other = await fixture({ metadata });
      const otherAuth = await other.bearer();
      const listed = toolNames((await other.post(listTools, otherAuth)).body);
      expect(listed).not.toContain("agent_setup_plan_save");
      // Everything else is the same as in the setup chat.
      expect(setupTools.filter((name) => name !== "agent_setup_plan_save")).toEqual(listed);
      const refused = await other.post(savePlan, otherAuth);
      expect(JSON.stringify(refused.body)).not.toContain('"revision"');
      expect((refused.body!.result as { isError?: boolean } | undefined)?.isError ?? true).toBe(
        true,
      );
    }
  });
});

describe("tasks between chats", () => {
  test("only a workspace that turned them on lists and runs the tools", async () => {
    const { bearer, post, grant, sessionId } = await fixture();
    const without = await bearer();
    // As the worker of a chat that had them signs it; the workspace may have turned them off since.
    const authorization = await bearer({
      firstPartyMcpTools: [...DEFAULT_FIRST_PARTY_MCP_TOOLS, "task_set", "task_read"],
    });
    const tools = async (auth: string) =>
      (
        (await post(listTools, auth)).body!.result as {
          tools: Array<{ name: string; inputSchema: unknown }>;
        }
      ).tools;
    const call = async (name: string, args: Record<string, unknown>, _meta = {}) => {
      const { body } = await post(
        { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name, arguments: args, _meta } },
        authorization,
      );
      return body!.result as { isError?: boolean; content: Array<{ text: string }> } | undefined;
    };
    const rows = async () =>
      (
        await shared.admin<{ title: string; owner: string }[]>`
          select title, owner_session_id as owner from agent_tasks
          where workspace_id = ${grant.workspaceId} order by number`
      ).map(({ title, owner }) => ({ title, owner }));
    const mine = { tasks: [{ title: "Mine" }] };

    const off = await tools(authorization);
    // Off, no tool and no schema tells of them.
    expect(JSON.stringify(off)).not.toMatch(/task_set|task_read/);
    expect(off).toEqual(await tools(without));
    expect((await call("task_set", mine))?.isError ?? true).toBe(true);
    expect(await rows()).toEqual([]);

    await shared.admin`update workspaces set settings = settings || '{"agentTasksEnabled": true}'
      where id = ${grant.workspaceId}`;
    const on = await tools(authorization);
    const others = (list: typeof on) =>
      list.filter(({ name }) => !["task_set", "task_read", "session_create"].includes(name));
    expect(others(on)).toEqual(others(off));
    const [startOn, startOff] = [on, off].map((list) =>
      list.find(({ name }) => name === "session_create"),
    );
    // With them, a chat can be started on a task instead of a first message, and that is all.
    const { task, ...sameFields } = startOn!.inputSchema.properties as Record<string, unknown>;
    expect(task).toBeDefined();
    const { properties, required, ...schemaOff } = startOff!.inputSchema;
    expect(required).toEqual(["initialMessage"]);
    expect(startOn).toEqual({
      ...startOff!,
      inputSchema: { ...schemaOff, properties: expect.anything() },
    } as never);
    expect(sameFields).toEqual(properties as never);
    expect(on.length).toBe(off.length + 2);
    expect(await tools(without)).toEqual(off);
    const meta = { opengeniOperationId: crypto.randomUUID() };
    const made = await call("task_set", mine, meta);
    expect(made?.isError ?? false, JSON.stringify(made)).toBe(false);
    // Sent again, it gets the same answer and makes no other.
    expect(await call("task_set", mine, meta)).toEqual(made);
    expect(await rows()).toEqual([{ title: "Mine", owner: sessionId }]);
    expect((await call("task_read", {}))?.content[0]!.text).toBe("#1 Mine. Open, yours.");
  });
});

describe("protocol-only message classification", () => {
  test("only handshakes and notifications skip the tool surface", () => {
    expect(isOpenGeniMcpProtocolOnlyMessage(initialize)).toBe(true);
    expect(isOpenGeniMcpProtocolOnlyMessage(initialized)).toBe(true);
    expect(isOpenGeniMcpProtocolOnlyMessage(ping)).toBe(true);
    expect(isOpenGeniMcpProtocolOnlyMessage(listTools)).toBe(false);
    expect(
      isOpenGeniMcpProtocolOnlyMessage({ jsonrpc: "2.0", id: 3, method: "tools/call", params: {} }),
    ).toBe(false);
    // A request that merely looks like a notification still gets the full path.
    expect(
      isOpenGeniMcpProtocolOnlyMessage({ jsonrpc: "2.0", id: 4, method: "notifications/x" }),
    ).toBe(false);
    expect(isOpenGeniMcpProtocolOnlyMessage({ jsonrpc: "2.0", id: 5, result: {} })).toBe(false);
    expect(isOpenGeniMcpProtocolOnlyMessage([initialize])).toBe(false);
    expect(isOpenGeniMcpProtocolOnlyMessage(null)).toBe(false);
  });
});
