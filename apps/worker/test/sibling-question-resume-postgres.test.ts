import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { tool } from "@openai/agents";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { ScriptedModel, assistantMessage, functionCall } from "@opengeni/testing/scripted-model";
import {
  acceptSessionApprovalDecision,
  acceptSessionHumanInputResponse,
  bootstrapWorkspace,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  listSessionEvents,
} from "@opengeni/db";
import { createProductionAgentRuntime, type OpenGeniRuntime } from "@opengeni/runtime";
import { createActivityTestHarness } from "../src/activities";

// One model step can ask for an approval and a question, or two questions.
// Answering one resumes the turn, which pauses again on the other. Real worker
// turn path and real PostgreSQL, with an offline ScriptedModel.
setDefaultTimeout(120_000);
let shared: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("sibling-question-resume");
  if (!acquired) throw new Error("Native PostgreSQL required for sibling question tests");
  shared = acquired;
  app = createDb(shared.appUrl, { searchPath: shared.schema });
}, 600_000);
afterAll(async () => {
  await app?.close();
  await shared?.release();
}, 60_000);

function question(callId: string) {
  return functionCall(
    "request_human_input",
    {
      questions: [
        {
          id: "environment",
          kind: "text",
          prompt: `Which environment for ${callId}?`,
          label: null,
          helpText: null,
          options: [],
          required: true,
          confirm: null,
          validation: null,
          secret: null,
          skillReview: null,
        },
      ],
      allowSkip: false,
      expiresInSeconds: null,
    },
    callId,
  );
}

function offlineRuntime(scripted: ScriptedModel, onApproved: () => void): OpenGeniRuntime {
  const production = createProductionAgentRuntime({ model: scripted });
  return {
    ...production,
    configure: () => {},
    resolveTurnModel: () => ({
      provider: { id: "test-chat", label: "Offline", kind: "api-key", api: "chat", builtin: false },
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
    buildAgent: (...args) => {
      const agent = production.buildAgent(...args);
      agent.tools.push(
        tool({
          name: "needs_approval",
          description: "Offline step a person approves",
          parameters: { type: "object", properties: {}, additionalProperties: false },
          strict: false,
          needsApproval: true,
          execute: async () => {
            onApproved();
            return "approved step done";
          },
        }),
      );
      return agent;
    },
  };
}

test.each(["approval", "question"] as const)(
  "after a sibling %s is answered, the step's other question can still be answered and the turn completes",
  async (answeredFirst) => {
    const subjectId = `user:sibling-question:${crypto.randomUUID()}`;
    const access = await bootstrapWorkspace(app.db, {
      accountExternalSource: "sibling-question",
      accountExternalId: crypto.randomUUID(),
      accountName: "Sibling question",
      workspaceExternalSource: "sibling-question",
      workspaceExternalId: crypto.randomUUID(),
      workspaceName: "Sibling question",
      subjectId,
    });
    const grant = access.workspaceGrants[0]!;
    const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
    const session = await createSession(app.db, {
      ...scope,
      createdBy: { kind: "subject", subjectId },
      initialMessage: "Deploy it",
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
    let approvedRuns = 0;
    const scripted = new ScriptedModel([
      {
        id: `step-1-${session.id}`,
        output: [
          answeredFirst === "approval"
            ? functionCall("needs_approval", {}, "first")
            : question("first"),
          question("second"),
        ],
      },
      { id: `answer-${session.id}`, output: [assistantMessage("Deployed.")] },
    ]);
    const activities = createActivityTestHarness({
      settings: testSettings({
        databaseUrl: shared.appUrl,
        openaiModel: "scripted-model",
        sandboxBackend: "none",
      }),
      db: app.db,
      bus: new MemoryEventBus(),
      runtime: offlineRuntime(scripted, () => {
        approvedRuns += 1;
      }),
    });
    const run = async (triggerEventId?: string) =>
      await activities.runAgentTurn({
        ...scope,
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        trigger: triggerEventId ? { kind: "approval", triggerEventId } : { kind: "next" },
      });
    const answer = async (toolCallId: string) => {
      const [request] = await shared.admin<Array<{ id: string }>>`
        select id from session_human_input_requests
         where session_id = ${session.id} and tool_call_id = ${toolCallId}`;
      const accepted = await acceptSessionHumanInputResponse(app.db, {
        ...scope,
        sessionId: session.id,
        requestId: request!.id,
        response: {
          outcome: "answered",
          answers: [{ questionId: "environment", values: ["staging"] }],
        },
        respondedBy: subjectId,
      });
      if (accepted.action !== "accepted") throw new Error(`answer: ${accepted.action}`);
      return accepted.event.id;
    };

    expect((await run()).status).toBe("requires_action");
    let firstEventId: string;
    if (answeredFirst === "approval") {
      const requested = (
        await listSessionEvents(app.db, scope.workspaceId, session.id, { after: 0, limit: 500 })
      ).find((event) => event.type === "session.requiresAction");
      const { approvals } = requested!.payload as { approvals: Array<{ id: string }> };
      const decision = await acceptSessionApprovalDecision(app.db, {
        ...scope,
        sessionId: session.id,
        subjectId,
        payload: { approvalId: approvals[0]!.id, decision: "approve" },
        clientEventId: crypto.randomUUID(),
      });
      if (decision.action !== "accepted") throw new Error(`decision: ${decision.action}`);
      firstEventId = decision.event.id;
    } else {
      firstEventId = await answer("first");
    }
    expect((await run(firstEventId)).status).toBe("requires_action");
    expect(scripted.calls).toBe(1);

    expect((await run(await answer("second"))).status).toBe("idle");
    expect(scripted.calls).toBe(2);
    expect(approvedRuns).toBe(answeredFirst === "approval" ? 1 : 0);
    const turns = await shared.admin<Array<{ status: string }>>`
      select status from session_turns where session_id = ${session.id}`;
    expect(turns.map((turn) => turn.status)).toEqual(["completed"]);
  },
);
