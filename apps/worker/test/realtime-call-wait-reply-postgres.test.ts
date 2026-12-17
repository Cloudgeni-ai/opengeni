import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  addSessionSystemUpdate,
  applySessionTurnSettlement,
  beginSessionRealtimeInTransaction,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getSession,
  getSessionTurn,
  initializeSessionStartAtomically,
  listSessionEvents,
  waitForSessionInputWithEvent,
  withWorkspaceSessionActivityRls,
  type SessionActivityDatabase,
} from "@opengeni/db";
import * as schema from "@opengeni/db/schema";
import { tool } from "@openai/agents";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { createProductionAgentRuntime, prepareAgentTools } from "@opengeni/runtime";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { turnContentEvents } from "@opengeni/testing/assertions";
import { functionCall, ScriptedModel } from "@opengeni/testing/scripted-model";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createActivityTestHarness } from "../src/activities";

// A turn that machine input started places an agent call, the person answers,
// and the turn ends with wait_for_input whose reply is the brief to say on the
// call. Through the production worker turn (real PostgreSQL), the live voice
// must receive that reply as the turn's answer, while `turn.completed` keeps
// recording a reply only for turns that answer a person's message. The
// first-party MCP server is an in-process fake whose wait_for_input commits
// the real wait with the calling attempt's authority, as the API does.

const FIRST_PARTY_URL = "http://127.0.0.1:8000/v1/workspaces/{workspaceId}/mcp";

describe("an agent call's brief reaches the voice (production worker, PostgreSQL)", () => {
  let shared: SharedTestDatabase;
  let client: ReturnType<typeof createDb>;
  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("realtime-call-wait-reply");
    if (!acquired) throw new Error("Real PostgreSQL is required");
    shared = acquired;
    client = createDb(shared.appUrl);
  }, 180_000);
  afterAll(async () => {
    await client?.close();
    await shared?.release();
  }, 60_000);

  async function inWorkspace<T>(
    workspaceId: string,
    fn: (db: SessionActivityDatabase) => Promise<T>,
  ): Promise<T> {
    return await withWorkspaceSessionActivityRls(client.db, workspaceId, (db) =>
      db.transaction((tx) => fn(tx as unknown as SessionActivityDatabase)),
    );
  }

  async function activeAttemptActor(workspaceId: string, sessionId: string) {
    const active = await getSession(client.db, workspaceId, sessionId);
    const turn = await getSessionTurn(client.db, workspaceId, active!.activeTurnId!);
    return {
      type: "agent_attempt" as const,
      sessionId,
      turnId: turn!.id,
      attemptId: turn!.activeAttemptId!,
      executionGeneration: turn!.executionGeneration,
    };
  }

  test("a turn no person's message started relays its wait reply to the call it placed", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "realtime-call-wait-reply",
      accountExternalId: suffix,
      accountName: "Realtime call wait reply",
      workspaceExternalSource: "realtime-call-wait-reply",
      workspaceExternalId: suffix,
      workspaceName: "Realtime call wait reply",
      subjectId: `user:${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const workspaceId = grant.workspaceId!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId,
      initialMessage: "Watch the release and call me if it needs a decision.",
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
    });
    // The person's first turn already ended.
    const firstAttemptId = crypto.randomUUID();
    const first = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: firstAttemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (first.action !== "claimed") throw new Error(`first turn was not claimed: ${first.action}`);
    const firstSettled = await applySessionTurnSettlement(client.db, workspaceId, {
      sessionId: session.id,
      turnId: first.turn.id,
      triggerEventId: first.turn.triggerEventId,
      attemptId: firstAttemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { output: "Watching it." } }],
    });
    expect(firstSettled.action).toBe("settled");
    // Machine input, not a person's message, starts the next turn.
    const message = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId: session.id,
      kind: "agent_message",
      classification: "info",
      sourceId: "release-agent",
      dedupeKey: `release-blocked-${suffix}`,
      summary: "The release is blocked on a migration choice.",
      payload: {
        type: "agent_message",
        text: "The release is blocked on a migration choice.",
        operationId: crypto.randomUUID(),
      },
    });
    if (!("update" in message)) throw new Error("Agent message was not accepted");

    let realtimeId: string | null = null;
    const waits: Array<Record<string, unknown>> = [];
    const mcpFetchImpl = async (_url: unknown, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response(null, { status: 405 });
      const request = JSON.parse(String(init.body));
      if (request.id === undefined) return new Response(null, { status: 202 });
      let result: unknown;
      if (request.method === "initialize") {
        result = {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "first-party-fake", version: "1" },
        };
      } else if (request.method === "tools/list") {
        result = {
          tools: [
            {
              name: "wait_for_input",
              inputSchema: {
                type: "object",
                properties: { reason: { type: "string" }, reply: { type: "string" } },
              },
            },
          ],
        };
      } else if (request.method === "tools/call") {
        if (request.params.name !== "wait_for_input") {
          throw new Error(`unexpected first-party call ${request.params.name}`);
        }
        const args = (request.params.arguments ?? {}) as Record<string, unknown>;
        waits.push(args);
        await waitForSessionInputWithEvent(client.db, workspaceId, session.id, {
          reason: String(args.reason),
          timeoutSeconds: 600,
          command: {
            accountId: grant.accountId,
            actor: await activeAttemptActor(workspaceId, session.id),
            operationKey: crypto.randomUUID(),
          },
        });
        result = { content: [{ type: "text", text: '{"operation":"wait_for_input"}' }] };
      } else {
        throw new Error(`unexpected MCP method ${request.method}`);
      }
      return Response.json({ jsonrpc: "2.0", id: request.id, result });
    };

    const brief =
      "The release is blocked: the migration can run now with a short write pause, or tonight. I recommend tonight.";
    const model = new ScriptedModel([
      { output: [functionCall("place_call", {}, "call")] },
      {
        output: [
          functionCall(
            "opengeni__wait_for_input",
            { reason: "On the call about the release.", reply: brief },
            "wait",
          ),
        ],
      },
      { error: new Error("an accepted wait must end the turn") },
    ]);
    const production = createProductionAgentRuntime({ model });
    const runtime = {
      ...production,
      generateSessionTitle: undefined,
      prepareTools: async (...args: Parameters<typeof prepareAgentTools>) =>
        await prepareAgentTools(args[0], args[1], {
          ...args[2],
          mcpFetchImpl: mcpFetchImpl as never,
        }),
      buildAgent: (...args: Parameters<typeof production.buildAgent>) => {
        const agent = production.buildAgent(...args);
        agent.tools.push(
          tool({
            name: "place_call",
            description: "Call the user; returns once they answer.",
            parameters: z.object({}),
            // The person answers: a voice conversation now runs on this session.
            execute: async () => {
              const started = await inWorkspace(workspaceId, (tx) =>
                beginSessionRealtimeInTransaction(tx, {
                  accountId: grant.accountId,
                  workspaceId,
                  sessionId: session.id,
                  operationId: crypto.randomUUID(),
                  ownerSubjectId: grant.subjectId,
                  browserInstanceId: `phone-${suffix}`,
                  ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
                  model: "gpt-live-1-boulder-alpha",
                }),
              );
              realtimeId = started.mode.id;
              return "They answered. Your reply can also be spoken on the call.";
            },
          }),
        );
        return agent;
      },
    };
    const activities = createActivityTestHarness({
      settings: testSettings({
        databaseUrl: shared.appUrl,
        openaiModel: "scripted-model",
        sandboxBackend: "none",
        lazyToolSearchEnabled: false,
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
    expect(result.turnId).not.toBe(first.turn.id);
    expect(model.calls).toBe(2);
    expect(waits).toHaveLength(1);
    const turn = await getSessionTurn(client.db, workspaceId, result.turnId);
    expect(turn?.status).toBe("completed");
    expect(turn?.source).not.toBe("user");

    // The unread-attention and Slack answer is unchanged: no person asked.
    const events = turnContentEvents(await listSessionEvents(client.db, workspaceId, session.id));
    const completed = events.filter(
      (event) => event.type === "turn.completed" && event.turnId === result.turnId,
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]!.payload).not.toHaveProperty("reply");
    expect(
      events.some(
        (event) =>
          event.type === "agent.message.completed" &&
          event.turnId === result.turnId &&
          (event.payload as { text?: unknown }).text === brief,
      ),
    ).toBe(true);

    // The voice hears the brief, not "no answer".
    if (!realtimeId) throw new Error("The call never started");
    const terminal = await inWorkspace(workspaceId, (tx) =>
      tx
        .select()
        .from(schema.sessionRealtimeEntries)
        .where(
          and(
            eq(schema.sessionRealtimeEntries.realtimeId, realtimeId!),
            eq(schema.sessionRealtimeEntries.kind, "session_update"),
            sql`${schema.sessionRealtimeEntries.payload} ->> 'source' = 'assistant_terminal'`,
          ),
        ),
    );
    expect(terminal.map((entry) => entry.text)).toEqual([brief]);
    expect(terminal[0]!.payload).toMatchObject({ turnId: result.turnId, status: "completed" });
  });
});
