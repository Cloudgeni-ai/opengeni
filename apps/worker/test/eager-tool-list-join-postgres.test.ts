import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  getSessionTurn,
  initializeSessionStartAtomically,
  listSessionEvents,
} from "@opengeni/db";
import { createProductionAgentRuntime, prepareAgentTools } from "@opengeni/runtime";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { ScriptedModel } from "@opengeni/testing/scripted-model";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createActivityTestHarness } from "../src/activities";

// Opengeni's own MCP tool list runs alongside the turn's post-tool work and
// is joined before the Agent is built (production worker, real PostgreSQL).
// The join is what keeps the first request's tools exact and a failed list
// fatal before any model call; without it the Agent is built anyway.

const FIRST_PARTY_URL = "http://127.0.0.1:8000/v1/workspaces/{workspaceId}/mcp";

describe("eager first-party tool list join (production worker, PostgreSQL)", () => {
  let shared: SharedTestDatabase;
  let client: ReturnType<typeof createDb>;
  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("eager-tool-list-join");
    if (!acquired) throw new Error("Real PostgreSQL is required");
    shared = acquired;
    client = createDb(shared.appUrl);
  }, 180_000);
  afterAll(async () => {
    await client?.close();
    await shared?.release();
  }, 60_000);

  async function run(list: "succeeds" | "fails") {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "eager-tool-list-join",
      accountExternalId: suffix,
      accountName: "Eager tool list join",
      workspaceExternalSource: "eager-tool-list-join",
      workspaceExternalId: suffix,
      workspaceName: "Eager tool list join",
      subjectId: `user:${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const workspaceId = grant.workspaceId!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId,
      initialMessage: "Say hello.",
      resources: [],
      tools: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: grant.subjectId },
    });
    await initializeSessionStartAtomically(client.db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId: session.id,
      clientEventId: `initial:${suffix}`,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
      goal: { text: "Say hello." },
    });
    let listed = 0;
    const mcpFetchImpl = async (_url: unknown, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response(null, { status: 405 });
      const request = JSON.parse(String(init.body));
      if (request.id === undefined) return new Response(null, { status: 202 });
      if (request.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: request.id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "first-party-fake", version: "1" },
          },
        });
      }
      if (request.method !== "tools/list") throw new Error(`unexpected ${request.method}`);
      listed += 1;
      // Still listing while the worker's post-tool work runs.
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (list === "fails") {
        return Response.json({
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32603, message: "first-party tools/list failed" },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          tools: ["goal_update", "goal_complete"].map((name) => ({
            name,
            inputSchema: { type: "object", properties: { reason: { type: "string" } } },
          })),
        },
      });
    };
    const model = new ScriptedModel("hello");
    const production = createProductionAgentRuntime({ model });
    let agentsBuilt = 0;
    let eagerToolsListed: Promise<void> | undefined;
    const runtime = {
      ...production,
      generateSessionTitle: undefined,
      prepareTools: async (...args: Parameters<typeof prepareAgentTools>) => {
        const prepared = await prepareAgentTools(args[0], args[1], {
          ...args[2],
          mcpFetchImpl: mcpFetchImpl as never,
        });
        eagerToolsListed = prepared.eagerToolsListed;
        return prepared;
      },
      buildAgent: (...args: Parameters<typeof production.buildAgent>) => {
        agentsBuilt += 1;
        return production.buildAgent(...args);
      },
    };
    const activities = createActivityTestHarness({
      settings: testSettings({
        databaseUrl: shared.appUrl,
        openaiModel: "scripted-model",
        sandboxBackend: "none",
        lazyToolSearchEnabled: true,
        integrationsAllowPrivateNetworkTargets: true,
        mcpServers: [{ id: "opengeni", url: FIRST_PARTY_URL, cacheToolsList: false }],
      }),
      db: client.db,
      bus: new MemoryEventBus(),
      runtime,
    });
    const result = await activities.runAgentTurn({
      accountId: grant.accountId,
      workspaceId,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (result.status === "unclaimed") throw new Error("Expected a claimed turn");
    const events = await listSessionEvents(client.db, workspaceId, session.id);
    return {
      model,
      listed,
      agentsBuilt,
      eagerToolsListed,
      turn: await getSessionTurn(client.db, workspaceId, result.turnId),
      toolsSteps: events
        .filter(
          (event) =>
            event.type.startsWith("turn.startup.phase.") &&
            (event.payload as { phase?: string }).phase === "tools",
        )
        .map((event) => event.type),
    };
  }

  test("the list overlaps post-tool work and the first request has its tools", async () => {
    const actual = await run("succeeds");
    // The worker took the overlapped path.
    expect(actual.eagerToolsListed).toBeDefined();
    expect(actual.listed).toBe(1);
    expect(actual.agentsBuilt).toBe(1);
    expect(actual.model.calls).toBe(1);
    const tools = (actual.model.requests[0]!.tools ?? []).map((tool) => tool.name);
    expect(tools).toEqual(
      expect.arrayContaining(["opengeni__goal_update", "opengeni__goal_complete"]),
    );
    expect(actual.turn?.status).toBe("completed");
    expect(actual.toolsSteps).toEqual([
      "turn.startup.phase.started",
      "turn.startup.phase.completed",
    ]);
  }, 60_000);

  test("a failed list fails the turn before the Agent is built or the model is called", async () => {
    const actual = await run("fails");
    expect(actual.eagerToolsListed).toBeDefined();
    expect(actual.agentsBuilt).toBe(0);
    expect(actual.model.calls).toBe(0);
    expect(actual.turn?.status).toBe("failed");
    expect(actual.toolsSteps).toEqual(["turn.startup.phase.started", "turn.startup.phase.failed"]);
  }, 60_000);
});
