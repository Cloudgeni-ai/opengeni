import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ModelRequest, StreamEvent } from "@openai/agents";
import { APIError } from "openai";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  getSessionTurn,
  initializeSessionStartAtomically,
  listSessionEvents,
} from "@opengeni/db";
import { createObservability, turnExecutionTelemetryKey } from "@opengeni/observability";
import { createProductionAgentRuntime } from "@opengeni/runtime";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { ScriptedModel } from "@opengeni/testing/scripted-model";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import {
  recordModelTransportDispatched,
  recordModelTransportStarted,
} from "../../../packages/runtime/src/model-preparation-diagnostics";
import { createActivityTestHarness } from "../src/activities";

// End to end through the production worker and real PostgreSQL: a provider
// that answers HTTP 200 and then ends its stream with an error chunk (what
// the OpenAI SDK throws for an SSE `error`) fails the turn with its own code,
// keeps the provider's text as detail, and logs one content-free diagnostic.
// A provider that fails before it answers keeps the failure it always had.

const PROVIDER_TEXT = "The model failed to generate a complete response. SECRET-PROMPT-ECHO";

class FailingStreamModel extends ScriptedModel {
  constructor(private readonly when: "after_first_byte" | "before_first_byte") {
    super("unused");
  }

  override async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    this.requests.push(request);
    this.calls += 1;
    // The same transport admission and dispatch boundaries a real HTTP provider passes.
    await recordModelTransportStarted();
    recordModelTransportDispatched(performance.now());
    if (this.when === "after_first_byte") {
      yield { type: "response_started" } as StreamEvent;
      yield { type: "output_text_delta", delta: "Let me " } as StreamEvent;
    }
    throw new APIError(
      undefined,
      { message: PROVIDER_TEXT, type: "api_error" },
      undefined,
      new Headers(),
    );
  }
}

describe("provider stream failures (production worker, PostgreSQL)", () => {
  let shared: SharedTestDatabase;
  let client: ReturnType<typeof createDb>;
  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("provider-stream-failure");
    if (!acquired) throw new Error("Real PostgreSQL is required");
    shared = acquired;
    client = createDb(shared.appUrl);
  }, 180_000);
  afterAll(async () => {
    await client?.close();
    await shared?.release();
  }, 60_000);

  async function failedTurn(when: "after_first_byte" | "before_first_byte") {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "provider-stream-failure",
      accountExternalId: suffix,
      accountName: "Provider stream failure",
      workspaceExternalSource: "provider-stream-failure",
      workspaceExternalId: suffix,
      workspaceName: "Provider stream failure",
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
      goal: null,
    });
    const model = new FailingStreamModel(when);
    const settings = testSettings({
      databaseUrl: shared.appUrl,
      openaiModel: "scripted-model",
      sandboxBackend: "none",
      // The production log shape: JSON through the public projection.
      observabilityStructuredLogs: true,
    });
    const activities = createActivityTestHarness({
      settings,
      db: client.db,
      bus: new MemoryEventBus(),
      observability: createObservability(settings, { component: "worker" }),
      runtime: { ...createProductionAgentRuntime({ model }), generateSessionTitle: undefined },
    });
    const warnings: string[] = [];
    const originalWarn = console.warn;
    const originalError = console.error;
    const originalLog = console.log;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    console.error = () => {};
    console.log = () => {};
    let turnId: string | undefined;
    const attemptId = crypto.randomUUID();
    try {
      const result = await activities.runAgentTurn({
        accountId: grant.accountId,
        workspaceId,
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        trigger: { kind: "next" },
      });
      if (result.status !== "unclaimed") turnId = result.turnId;
    } finally {
      console.warn = originalWarn;
      console.error = originalError;
      console.log = originalLog;
    }
    if (!turnId) throw new Error("Expected a claimed turn");
    const events = await listSessionEvents(client.db, workspaceId, session.id);
    return {
      sessionId: session.id,
      turnId,
      correlationId: turnExecutionTelemetryKey(workspaceId, session.id, attemptId),
      modelCalls: model.calls,
      turn: await getSessionTurn(client.db, workspaceId, turnId),
      failed: events.find((event) => event.type === "turn.failed")?.payload as
        | Record<string, unknown>
        | undefined,
      diagnostics: warnings.filter((line) => line.includes("model stream failed after first byte")),
    };
  }

  test("a stream that fails after its first event gets its own code and one diagnostic", async () => {
    const result = await failedTurn("after_first_byte");
    expect(result.modelCalls).toBe(1);
    expect(result.turn?.status).toBe("failed");
    expect(result.failed).toMatchObject({
      code: "provider_stream_failed",
      retryable: false,
      error: "The model provider ended its response with an error.",
      providerErrorType: "api_error",
      // A deployment-paid model: the failure stays ours.
      failureOrigin: "platform",
    });
    expect(String(result.failed?.detail)).toContain("The model failed to generate");
    expect(result.diagnostics).toHaveLength(1);
    const line = JSON.parse(result.diagnostics[0]!) as Record<string, unknown>;
    // Every diagnostic field survives the public log projection.
    expect(line).toMatchObject({
      level: "warn",
      message: "model stream failed after first byte",
      correlationId: result.correlationId,
      streamStage: "after_first_byte",
      failureCode: "provider_stream_failed",
      providerErrorClass: "APIError",
      providerErrorType: "api_error",
      model: "scripted-model",
    });
    expect(typeof line.provider).toBe("string");
    expect(typeof line.durationMs).toBe("number");
    expect(typeof line.msAfterFirstByte).toBe("number");
    // Raw tenancy and conversation identifiers stay out of public logs.
    expect(result.diagnostics[0]).not.toContain(result.sessionId);
    expect(result.diagnostics[0]).not.toContain(result.turnId);
    expect(result.diagnostics[0]).not.toContain("SECRET-PROMPT-ECHO");
  }, 120_000);

  test("a provider that fails before it answers keeps its old failure and logs nothing new", async () => {
    const result = await failedTurn("before_first_byte");
    expect(result.turn?.status).toBe("failed");
    expect(result.failed?.code).toBeUndefined();
    expect(String(result.failed?.error)).toContain("The model failed to generate");
    expect(result.diagnostics).toEqual([]);
  }, 120_000);
});
