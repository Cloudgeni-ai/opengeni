import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { tool } from "@openai/agents";
import { z } from "zod";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  listSessionEvents,
} from "@opengeni/db";
import { createProductionAgentRuntime, type OpenGeniRuntime } from "@opengeni/runtime";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { assistantMessage, functionCall, ScriptedModel } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import { createActivityTestHarness } from "../src/activities";

/**
 * A request whose fixed part (tool schemas, instructions, retained messages,
 * the current turn) is already above the automatic compaction trigger. Every
 * provider response reports this many input tokens, however short the history
 * is, so compaction can never bring a request below the trigger.
 */
const AUTO_COMPACT_TOKEN_LIMIT = 95_000;
const FLOOR_INPUT_TOKENS = 100_000;

describe("automatic compaction when the fixed request floor is above its trigger", () => {
  let shared: SharedTestDatabase;
  let client: ReturnType<typeof createDb>;

  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("automatic-compaction-floor");
    if (!acquired) throw new Error("PostgreSQL test database unavailable");
    shared = acquired;
    client = createDb(shared.appUrl);
  }, 180_000);

  afterAll(async () => {
    await client?.close();
    await shared?.release();
  }, 60_000);

  async function runTurn(input: {
    toolSteps: number;
    toolOutputChars: number;
    /** The summary text of the nth checkpoint request (1-based). */
    summary: (call: number) => string;
    effectiveContextWindowTokens?: number;
  }) {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Automatic compaction floor",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Automatic compaction floor",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const workspaceId = grant.workspaceId!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId,
      initialMessage: "Work through every step of the checklist, then report.",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await initializeSessionStartAtomically(client.db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId: session.id,
      reasoningEffortFallback: "medium",
      createdEventPayload: {},
      goal: null,
    });

    const scriptedModel = new ScriptedModel([
      ...Array.from({ length: input.toolSteps }, (_, step) => ({
        inputTokens: FLOOR_INPUT_TOKENS,
        output: [functionCall("checklist_step", { step }, `call-step-${step}`)],
      })),
      {
        inputTokens: FLOOR_INPUT_TOKENS,
        output: [assistantMessage("Every checklist step is done.")],
      },
    ]);
    // A chat route summarizes on the agent's prepared request through the
    // route's own model; this one answers every checkpoint request.
    const summaryModel = new ScriptedModel(
      Array.from({ length: 16 }, (_, index) => ({
        id: `chatcmpl-floor-${index + 1}`,
        inputTokens: 321,
        outputText: input.summary(index + 1),
        // The route's chat model reports the finish reason; only `stop` is a summary.
        providerData: { finish_reason: "stop" },
      })),
    );
    const unusedClient = {} as NonNullable<
      ReturnType<OpenGeniRuntime["resolveTurnModel"]>
    >["client"];
    const productionRuntime = createProductionAgentRuntime({ model: scriptedModel });
    const toolResults: string[] = [];
    const stream: {
      callsBefore: number;
      contextSignal: NonNullable<
        Parameters<OpenGeniRuntime["runStream"]>[3]
      >["contextCompactionSignal"];
    } = { callsBefore: 0, contextSignal: undefined };
    const runtime: OpenGeniRuntime = {
      ...productionRuntime,
      configure: () => undefined,
      resolveTurnModel: () => ({
        provider: {
          id: "test-chat",
          label: "Test chat",
          kind: "api-key",
          api: "chat",
          builtin: false,
        },
        client: unusedClient,
        model: summaryModel,
        configured: {
          id: "scripted-model",
          label: "Scripted model",
          providerId: "test-chat",
          providerLabel: "Test chat",
          api: "chat",
          contextWindowTokens: 1_000_000,
          effectiveContextWindowTokens: input.effectiveContextWindowTokens ?? 1_000_000,
          autoCompactTokenLimit: AUTO_COMPACT_TOKEN_LIMIT,
          reasoningEffort: false,
          hostedWebSearch: false,
        },
      }),
      runStream: async (agent, prepared, settings, options) => {
        stream.callsBefore = scriptedModel.calls;
        stream.contextSignal = options?.contextCompactionSignal;
        return await productionRuntime.runStream(agent, prepared, settings, options);
      },
      buildAgent: (...args: Parameters<typeof productionRuntime.buildAgent>) => {
        const agent = productionRuntime.buildAgent(...args);
        agent.tools.push(
          tool({
            name: "checklist_step",
            description: "Do one checklist step.",
            parameters: z.object({ step: z.number() }),
            execute: async ({ step }) => {
              // A real tool takes long enough for the worker to keep this
              // response's provider usage before the next request is
              // prepared; this instant fixture waits for exactly that. The
              // usage event is visible earlier, so it is not a safe sign.
              const responses = scriptedModel.calls - stream.callsBefore;
              const deadline = Date.now() + 60_000;
              while ((stream.contextSignal?.()?.revision ?? 0) < responses) {
                if (Date.now() > deadline) throw new Error("the response's usage never arrived");
                await Bun.sleep(5);
              }
              const result = `Result of checklist step ${step}: ${"observed detail ".repeat(
                Math.ceil(input.toolOutputChars / 16),
              )}`.slice(0, input.toolOutputChars);
              toolResults.push(result);
              return result;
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
        contextWindowTokens: 1_000_000,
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
    const events = await listSessionEvents(client.db, workspaceId, session.id, {
      after: 0,
      limit: 1_000,
    });
    // The model step that each compaction landmark followed.
    const requestInputs = scriptedModel.requests.map((request) => JSON.stringify(request.input));
    return {
      result,
      events,
      scriptedModel,
      summaryCalls: summaryModel.calls,
      toolResults,
      requestInputs,
    };
  }

  const eventsOfType = (events: Awaited<ReturnType<typeof runTurn>>["events"], type: string) =>
    events.filter((event) => event.type === type);

  test("a short history is not compacted after every step, and the turn completes", async () => {
    // Each step adds only a little history: compacting it would just replace
    // the model's newest tool results with a summary and keep the request
    // above the trigger. Before the fix, the worker compacted after every
    // step, the model lost its own just-finished work, and once a summary
    // repeated the checkpoint the turn failed with context_compaction_failed.
    const run = await runTurn({
      toolSteps: 8,
      toolOutputChars: 2_000,
      summary: (call) => `Checklist progress checkpoint ${Math.min(call, 3)}.`,
    });
    const types = run.events.map((event) => event.type);
    expect(types).not.toContain("turn.failed");
    expect(types).toContain("turn.completed");
    expect(eventsOfType(run.events, "session.context.compaction.started")).toHaveLength(0);
    expect(eventsOfType(run.events, "session.context.compacted")).toHaveLength(0);
    expect(run.summaryCalls).toBe(0);
    // Every step ran once, and the final request still shows the model all
    // of its own tool results.
    expect(run.toolResults).toHaveLength(8);
    expect(run.scriptedModel.calls).toBe(9);
    const finalRequest = run.requestInputs.at(-1)!;
    for (let step = 0; step < 8; step += 1) {
      expect(finalRequest).toContain(`Result of checklist step ${step}:`);
    }
  }, 180_000);

  test("compacts once enough new history accumulates, not after every step", async () => {
    // About 6,000 tokens per step: a checkpoint can free real room after a
    // few steps, so it still compacts, but only once per few steps.
    const run = await runTurn({
      toolSteps: 8,
      toolOutputChars: 24_000,
      summary: (call) => `Checklist progress checkpoint ${call}.`,
    });
    const types = run.events.map((event) => event.type);
    expect(types).not.toContain("turn.failed");
    expect(types).toContain("turn.completed");
    const compactions = eventsOfType(run.events, "session.context.compacted");
    expect(compactions.length).toBeGreaterThanOrEqual(1);
    expect(compactions.length).toBeLessThanOrEqual(3);
    for (const compaction of compactions) {
      expect(compaction.payload).toMatchObject({ trigger: "proactive" });
    }
    expect(run.toolResults).toHaveLength(8);
    expect(run.scriptedModel.calls).toBe(9);
  }, 180_000);

  test("an automatic checkpoint that cannot shrink the request does not fail the turn", async () => {
    // The summary never changes, so the second checkpoint would rebuild the
    // exact history the first one installed (replacement_unchanged). The
    // request still fits the model's real window, so the turn continues.
    const run = await runTurn({
      toolSteps: 8,
      toolOutputChars: 24_000,
      summary: () => "Checklist progress checkpoint.",
    });
    const types = run.events.map((event) => event.type);
    expect(types).not.toContain("turn.failed");
    expect(types).toContain("turn.completed");
    expect(eventsOfType(run.events, "session.context.compacted")).toHaveLength(1);
    const skipped = eventsOfType(run.events, "session.context.compaction.skipped");
    expect(skipped.length).toBeGreaterThanOrEqual(1);
    expect(skipped[0]!.payload).toMatchObject({ reason: "replacement_unchanged" });
    expect(run.toolResults).toHaveLength(8);
    expect(run.scriptedModel.calls).toBe(9);
  }, 180_000);

  test("an automatic checkpoint that cannot shrink a request over the real window still fails", async () => {
    // Same as above, but the model's real input window is smaller than the
    // request: continuing would only reach a provider overflow, so the turn
    // fails as it did before.
    const run = await runTurn({
      toolSteps: 8,
      toolOutputChars: 24_000,
      summary: () => "Checklist progress checkpoint.",
      effectiveContextWindowTokens: FLOOR_INPUT_TOKENS - 1_000,
    });
    const failed = eventsOfType(run.events, "turn.failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.payload).toMatchObject({ code: "context_compaction_failed" });
  }, 180_000);
});
