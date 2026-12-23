import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import type { ModelRequest } from "@openai/agents";
import {
  appendSessionEvents,
  bootstrapWorkspace,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  withSessionRlsActorContext,
} from "@opengeni/db";
import { enqueueSessionTurnForTest } from "@opengeni/db/session-turn-fixtures";
import { createProductionAgentRuntime, type OpenGeniRuntime } from "@opengeni/runtime";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { startPgWireProxy, type PgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { assistantMessage, ScriptedModel } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createActivityTestHarness } from "../src/activities";

// What a turn asks of PostgreSQL between its claim and its first model request:
// how many statements, and how many of them in a row wait for the one before.
// Each statement costs CPU on both sides, each wait costs the person time. A
// change that raises a number here needs a reason; one that lowers it should
// lower the budget too.
const STATEMENT_BUDGET = 400;
const SERIAL_WAIT_BUDGET = 275;
/**
 * Longer than the worker's own work between two statements (see startPgWireProxy),
 * short enough that what a turn reads early is still fresh when it is used.
 */
const NETWORK_DELAY_MS = 8;

setDefaultTimeout(180_000);
let shared: RestrictedRuntimeTestDatabase;
let proxy: PgWireProxy;
let app: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("turn-start-database-budget");
  if (!acquired) throw new Error("Native PostgreSQL required for the turn-start database budget");
  shared = acquired;
  proxy = await startPgWireProxy(shared.appUrl);
  app = createDb(proxy.url, { searchPath: shared.schema });
}, 600_000);
afterAll(async () => {
  await app?.close();
  await proxy?.close();
  await shared?.release();
}, 60_000);

/** Reads the proxy when a turn sends its first request. */
class MeasuredModel extends ScriptedModel {
  readonly firstRequests: Array<{ statements: number; serialWaits: number }> = [];
  override async *getStreamedResponse(request: ModelRequest) {
    this.firstRequests.push({
      statements: proxy.counts().statements,
      serialWaits: proxy.serialWaits(),
    });
    yield* super.getStreamedResponse(request);
  }
}

function runtimeFor(model: ScriptedModel): OpenGeniRuntime {
  const production = createProductionAgentRuntime({ model });
  return {
    ...production,
    configure: () => {},
    resolveTurnModel: () => ({
      provider: { id: "test-chat", label: "Offline", kind: "api-key", api: "chat", builtin: false },
      client: {} as NonNullable<ReturnType<OpenGeniRuntime["resolveTurnModel"]>>["client"],
      model,
      configured: {
        id: "scripted-model",
        label: "Offline",
        providerId: "test-chat",
        providerLabel: "Offline",
        api: "chat",
        contextWindowTokens: 250_000,
        effectiveContextWindowTokens: 250_000,
        autoCompactTokenLimit: 225_000,
        reasoningEffort: false,
        hostedWebSearch: false,
      },
    }),
  };
}

test("a turn's start stays within its database budget", async () => {
  const subjectId = `user:turn-start-budget:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "turn-start-budget",
    accountExternalId: crypto.randomUUID(),
    accountName: "Turn start budget",
    workspaceExternalSource: "turn-start-budget",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Turn start budget",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  const session = await createSession(app.db, {
    ...scope,
    createdBy: { kind: "subject", subjectId },
    initialMessage: "First question",
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(app.db, {
    ...scope,
    sessionId: session.id,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
    goal: null,
  });
  const model = new MeasuredModel(
    Array.from({ length: 4 }, () => ({ output: [assistantMessage("done")] })),
  );
  const activities = createActivityTestHarness({
    settings: testSettings({
      databaseUrl: proxy.url,
      openaiModel: "scripted-model",
      sandboxBackend: "none",
    }),
    db: app.db,
    bus: new MemoryEventBus(),
    runtime: runtimeFor(model),
  });
  const runTurn = async () => {
    proxy.reset();
    const result = await activities.runAgentTurn({
      ...scope,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(result.status).toBe("idle");
  };
  const enqueue = async (text: string) => {
    const [trigger] = await appendSessionEvents(app.db, scope.workspaceId, session.id, [
      { type: "user.message", payload: { text } },
    ]);
    await withSessionRlsActorContext({ subjectId }, () =>
      enqueueSessionTurnForTest(app.db, {
        ...scope,
        sessionId: session.id,
        triggerEventId: trigger!.id,
        temporalWorkflowId: `session-${session.id}`,
        source: "user",
        prompt: text,
        resources: [],
        tools: [],
        model: "scripted-model",
        reasoningEffort: "medium",
        sandboxBackend: "none",
        metadata: {},
        initiator: { kind: "subject", subjectId },
      }),
    );
  };

  // The first turn also fills what the worker keeps between turns.
  await runTurn();
  proxy.setDelayMs(NETWORK_DELAY_MS);
  for (const text of ["Second question", "Third question", "Fourth question"]) {
    await enqueue(text);
    await runTurn();
  }
  const [, ...warm] = model.firstRequests;
  console.info("turn start:", JSON.stringify(warm));
  expect(warm).toHaveLength(3);
  // The best of three turns: load on the machine can only add waits.
  expect(Math.min(...warm.map((turn) => turn.statements))).toBeLessThanOrEqual(STATEMENT_BUDGET);
  expect(Math.min(...warm.map((turn) => turn.serialWaits))).toBeLessThanOrEqual(SERIAL_WAIT_BUDGET);
});
