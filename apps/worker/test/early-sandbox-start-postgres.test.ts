import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { ScriptedModel, assistantMessage } from "@opengeni/testing/scripted-model";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  listSessionEvents,
} from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import {
  PROVIDER_REGISTRY,
  createProductionAgentRuntime,
  resolveTurnModel,
  type OpenGeniRuntime,
} from "@opengeni/runtime";
import { createActivityTestHarness } from "../src/activities";

// A repository turn starts its box in the background and answers without
// waiting for it. Through the real turn path and real PostgreSQL: a start the
// provider refuses leaves the turn untouched, and is reported exactly once.
setDefaultTimeout(120_000);
let shared: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("early-sandbox-start");
  if (!acquired) throw new Error("Native PostgreSQL required for early sandbox start tests");
  shared = acquired;
  app = createDb(shared.appUrl, { searchPath: shared.schema });
}, 600_000);
afterAll(async () => {
  await app?.close();
  await shared?.release();
}, 60_000);

async function repositorySession() {
  const subjectId = `user:early-sandbox-start:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "early-sandbox-start",
    accountExternalId: crypto.randomUUID(),
    accountName: "Early sandbox start",
    workspaceExternalSource: "early-sandbox-start",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Early sandbox start",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  const session = await createSession(app.db, {
    ...scope,
    createdBy: { kind: "subject", subjectId },
    initialMessage: "Say hello",
    resources: [{ kind: "repository", uri: "https://example.invalid/team/app.git", ref: "main" }],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "local",
  });
  await initializeSessionStartAtomically(app.db, {
    ...scope,
    sessionId: session.id,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
    goal: null,
  });
  return { ...scope, sessionId: session.id };
}

function runtimeFor(model: ScriptedModel): OpenGeniRuntime {
  return {
    ...createProductionAgentRuntime({ model }),
    configure: () => {},
    resolveTurnModel: (settings, modelId) => {
      resolveTurnModel(settings, modelId);
      return {
        provider: {
          id: "test-chat",
          label: "Offline",
          kind: "api-key",
          api: "chat",
          builtin: false,
        },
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
      };
    },
  };
}

test("a turn whose background box start is refused completes and reports the failure once", async () => {
  const chat = await repositorySession();
  const settings = testSettings({
    databaseUrl: shared.appUrl,
    openaiModel: "scripted-model",
    sandboxBackend: "local",
    sandboxOwnershipEnabled: true,
    sandboxLazyProvisionEnabled: true,
    observabilityStructuredLogs: true,
  });
  const observability = createObservability(settings, { component: "worker" });
  const reports: string[] = [];
  const warn = spyOn(console, "warn").mockImplementation((line?: unknown) => {
    if (String(line).includes("early sandbox start did not complete")) reports.push(String(line));
  });
  const build = spyOn(PROVIDER_REGISTRY.local, "build").mockImplementation(() => {
    throw new Error("raw-provider-text");
  });
  // Answer only after the start has settled, so the turn's own end cannot
  // cancel it first.
  class AnswerAfterStart extends ScriptedModel {
    override async *getStreamedResponse(
      request: Parameters<ScriptedModel["getStreamedResponse"]>[0],
    ) {
      const deadline = Date.now() + 10_000;
      while (reports.length === 0 && Date.now() < deadline) await Bun.sleep(20);
      yield* super.getStreamedResponse(request);
    }
  }
  const model = new AnswerAfterStart([{ inputTokens: 100, output: [assistantMessage("hello")] }]);
  let result: unknown;
  try {
    result = await createActivityTestHarness({
      settings,
      db: app.db,
      bus: new MemoryEventBus(),
      runtime: runtimeFor(model),
      observability,
    }).runAgentTurn({
      ...chat,
      workflowId: `session-${chat.sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(build).toHaveBeenCalled();
  } finally {
    build.mockRestore();
    warn.mockRestore();
  }

  expect(result).toMatchObject({ status: "idle" });
  expect(model.calls).toBe(1);
  const types = (
    await listSessionEvents(app.db, chat.workspaceId, chat.sessionId, { after: 0, limit: 200 })
  ).map((event) => event.type);
  expect(types).toContain("turn.completed");
  expect(types).not.toContain("turn.failed");

  expect(reports).toHaveLength(1);
  expect(JSON.parse(reports[0]!)).toMatchObject({
    level: "warn",
    backend: "local",
    sandboxStartStage: expect.any(String),
    failureCode: expect.any(String),
    correlationId: expect.stringMatching(/^turn_[0-9a-f]{32}$/),
  });
  for (const raw of ["raw-provider-text", chat.workspaceId, chat.sessionId]) {
    expect(reports[0]).not.toContain(raw);
  }
  const series = (await observability.prometheusMetrics())
    .split("\n")
    .filter((line) => line.startsWith("opengeni_sandbox_early_start_misses_total{"));
  expect(series).toHaveLength(1);
  expect(series[0]).toContain('backend="local"');
  expect(series[0]).toEndWith(" 1");
});
