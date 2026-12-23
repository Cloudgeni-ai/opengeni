import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  initializeSessionStartAtomically,
} from "@opengeni/db";
import { createProductionAgentRuntime, type OpenGeniRuntime } from "@opengeni/runtime";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { ScriptedModel, assistantMessage } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createActivityTestHarness } from "../src/activities";

let shared: SharedTestDatabase;
let app: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("turn-start-admission");
  if (!acquired) throw new Error("Native PostgreSQL required for the turn start admission test");
  shared = acquired;
  app = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await app?.close();
  await shared?.release();
}, 60_000);

/** Runs one turn without a title; counts the host's admissions before its first model request. */
async function admissionsOfOneTurn(refuseAt = Number.POSITIVE_INFINITY) {
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "turn-start-admission",
    accountExternalId: crypto.randomUUID(),
    accountName: "Turn start admission",
    workspaceExternalSource: "turn-start-admission",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Turn start admission",
    subjectId: `user:turn-start-admission:${crypto.randomUUID()}`,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(app.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "Answer once",
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(app.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
  });
  let admissions = 0;
  let beforeRequest: number | null = null;
  const scripted = new ScriptedModel([{ output: [assistantMessage("done")] }]);
  const getStreamedResponse = scripted.getStreamedResponse.bind(scripted);
  scripted.getStreamedResponse = (request) => {
    beforeRequest ??= admissions;
    return getStreamedResponse(request);
  };
  const production = createProductionAgentRuntime({ model: scripted });
  const runtime: OpenGeniRuntime = {
    ...production,
    configure: () => {},
    resolveTurnModel: () => ({
      provider: {
        id: "test-chat",
        label: "Offline",
        kind: "api-key",
        api: "chat",
        builtin: false,
      },
      client: {} as NonNullable<ReturnType<OpenGeniRuntime["resolveTurnModel"]>>["client"],
      model: scripted,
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
  const activities = createActivityTestHarness({
    settings: testSettings({
      databaseUrl: shared.appUrl,
      openaiModel: "scripted-model",
      sandboxBackend: "none",
      usageLimitsMode: "managed",
    }),
    db: app.db,
    bus: new MemoryEventBus(),
    runtime,
    entitlements: {
      admitRun: async () => {
        admissions += 1;
        return admissions >= refuseAt
          ? { allowed: false, reason: "refused by the test" }
          : { allowed: true };
      },
    } as NonNullable<Parameters<typeof createActivityTestHarness>[0]["entitlements"]>,
  });
  const result = await activities.runAgentTurn({
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  return { result, requests: scripted.calls, beforeRequest };
}

test("a turn without a title is admitted once at its claim and once at its first request", async () => {
  const turn = await admissionsOfOneTurn();
  expect(turn).toMatchObject({ requests: 1, beforeRequest: 2 });
}, 60_000);

test("a turn refused at its first request sends nothing", async () => {
  const turn = await admissionsOfOneTurn(2);
  expect(turn).toMatchObject({ requests: 0, beforeRequest: null });
}, 60_000);
