import { afterAll, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { tool, type ModelRequest } from "@openai/agents";
import {
  acceptSessionApprovalDecision,
  addSessionSystemUpdate,
  appendSessionEvents,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  listSessionEvents,
  sendAgentMessageInTransaction,
  submitHumanPromptInTransaction,
  updateOrganizationMember,
  withWorkspaceSubjectSessionActivityRls,
} from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { createProductionAgentRuntime, type OpenGeniRuntime } from "@opengeni/runtime";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import {
  ScriptedModel,
  assistantMessage,
  functionCall,
  type ScriptedModelStep,
} from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { ApplicationFailure } from "@temporalio/activity";
import { createActivityTestHarness } from "../src/activities";
import type { PreClaimFailureDetail } from "../src/activities/types";

// An agent wrote to a colleague's chat for a person who is then suspended. The
// message is dropped once, and the colleague's turn goes on. Through the
// production turn on real PostgreSQL, with the real suspension.
setDefaultTimeout(180_000);
let shared: RestrictedRuntimeTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("person-left-running-turn");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  // Changing a membership resolves its digest in the product schema.
  await shared.admin.unsafe(`alter extension pgcrypto set schema ${shared.schema}`);
  client = createDb(shared.appUrl, { searchPath: shared.schema });
}, 600_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

/** Keeps the input of every request. */
class RecordingModel extends ScriptedModel {
  sent: string[] = [];
  override async getResponse(request: ModelRequest) {
    this.sent.push(JSON.stringify(request.input));
    return await super.getResponse(request);
  }
  override async *getStreamedResponse(request: ModelRequest) {
    this.sent.push(JSON.stringify(request.input));
    yield* super.getStreamedResponse(request);
  }
}

function scriptedRuntime(model: ScriptedModel, during: () => Promise<void>): OpenGeniRuntime {
  const production = createProductionAgentRuntime({ model });
  const offline = (name: string, needsApproval: boolean, execute: () => Promise<string>) =>
    tool({
      name,
      description: "Offline",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      strict: false,
      needsApproval,
      execute,
    });
  return {
    ...production,
    generateSessionTitle: undefined,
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
    buildAgent: (...args) => {
      const agent = production.buildAgent(...args);
      agent.tools.push(
        offline("gated", true, async () => "GATED_RESULT"),
        offline("something_happens", false, async () => {
          await during();
          return "it happened";
        }),
      );
      return agent;
    },
  };
}

type Transaction = Parameters<typeof submitHumanPromptInTransaction>[0];

/** A colleague's chat with the model's `steps`, and a person whose agent can
 * write to it. */
async function colleaguesChat(steps: ScriptedModelStep[]) {
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "person-left-running-turn",
    accountExternalId: id,
    accountName: "Person left",
    workspaceExternalSource: "person-left-running-turn",
    workspaceExternalId: id,
    workspaceName: "Person left",
    subjectId: "service:bootstrap",
  });
  const grant = access.workspaceGrants[0]!;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  const join = async (role: "owner" | "member") => {
    const subjectId = `user:${crypto.randomUUID()}`;
    const [personal] = await shared.admin`insert into workspaces (account_id, name)
      values (${scope.accountId}, 'Personal') returning id`;
    const [membership] = await shared.admin`insert into organization_memberships
        (account_id, subject_id, role, status, personal_workspace_id, authorization_revision)
      values (${scope.accountId}, ${subjectId}, ${role}, 'active', ${personal!.id}, 1)
      returning id`;
    await shared.admin`insert into workspace_memberships
        (account_id, workspace_id, subject_id, role, permissions)
      values (${scope.accountId}, ${scope.workspaceId}, ${subjectId}, ${role},
        '["sessions:read","sessions:control"]'::jsonb)`;
    return { subjectId, membershipId: String(membership!.id) };
  };
  const colleague = await join("owner");
  const person = await join("member");
  const open = async (createdBy: string) => {
    const { id: sessionId } = await createSession(client.db, {
      ...scope,
      createdBy: { kind: "subject", subjectId: createdBy },
      initialMessage: "Start",
      resources: [],
      tools: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await initializeSessionStartAtomically(client.db, {
      ...scope,
      sessionId,
      reasoningEffortFallback: "medium",
      createdEventPayload: {},
      goal: null,
    });
    return sessionId;
  };
  const sessionId = await open(colleague.subjectId);
  const transaction = async <T>(subjectId: string, run: (tx: Transaction) => Promise<T>) =>
    await withWorkspaceSubjectSessionActivityRls(client.db, scope.workspaceId, subjectId, (db) =>
      db.transaction((tx) => run(tx as unknown as Transaction)),
    );
  const agentWrites = async () => {
    const callerId = await open(person.subjectId);
    const attemptId = crypto.randomUUID();
    const caller = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
      sessionId: callerId,
      workflowId: `session-${callerId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (caller.action !== "claimed") throw new Error("The calling agent has no turn");
    await appendSessionEvents(client.db, scope.workspaceId, callerId, [
      { type: "turn.started", turnId: caller.turn.id, payload: {} },
    ]);
    const { updateId } = await transaction(person.subjectId, (tx) =>
      sendAgentMessageInTransaction(tx, {
        ...scope,
        targetSessionId: sessionId,
        actor: {
          type: "agent_attempt",
          sessionId: callerId,
          turnId: caller.turn.id,
          attemptId,
          executionGeneration: caller.turn.executionGeneration,
        },
        operationKey: crypto.randomUUID(),
        text: "DIRECTION_OF_THE_PERSON",
      }),
    );
    return updateId;
  };
  const colleagueWrites = async (text: string) =>
    await transaction(colleague.subjectId, (tx) =>
      submitHumanPromptInTransaction(tx, {
        ...scope,
        sessionId,
        subjectId: colleague.subjectId,
        actor: { type: "human", subjectId: colleague.subjectId },
        personalConnectionDelegations: [],
        operationKey: crypto.randomUUID(),
        delivery: "send",
        text,
        resources: [],
        reasoningEffortFallback: "medium",
        source: "user",
      }),
    );
  /** A child that the colleague's waiting turn made has ended. */
  const childResult = async (parentTurnId: string) => {
    const childSessionId = crypto.randomUUID();
    await addSessionSystemUpdate(client.db, {
      ...scope,
      sessionId,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: childSessionId,
      dedupeKey: `result:${childSessionId}`,
      summary: "Child finished",
      payload: { type: "child_terminal_result", childSessionId, status: "idle" },
      lineage: { parentSessionId: sessionId, childSessionId, parentTurnId },
    });
    return childSessionId;
  };
  const suspend = async () => {
    const operationId = crypto.randomUUID();
    await updateOrganizationMember(client.db, {
      organizationId: scope.accountId,
      actorSubjectId: colleague.subjectId,
      operationId,
      membershipId: person.membershipId,
      transition: { kind: "suspend", expectedAuthorizationRevision: 1, operationId },
    });
  };
  const model = new RecordingModel(steps);
  let during: () => Promise<void> = async () => {};
  const settings = testSettings({
    databaseUrl: shared.appUrl,
    openaiModel: "scripted-model",
    sandboxBackend: "none",
  });
  const observability = createObservability(settings, { component: "worker-test" });
  const warned = spyOn(observability, "warn");
  const counted = spyOn(observability, "incrementCounter");
  const activities = createActivityTestHarness({
    settings,
    db: client.db,
    bus: new MemoryEventBus(),
    runtime: scriptedRuntime(model, () => during()),
    observability,
  });
  const attempt = async (triggerEventId?: string) =>
    await activities.runAgentTurn({
      ...scope,
      sessionId,
      workflowId: `session-${sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      trigger: triggerEventId ? { kind: "approval", triggerEventId } : { kind: "next" },
    });
  /** What the workflow does with a claim that was refused. */
  const refusedAttempt = async () => {
    const failure = await attempt().then(
      () => {
        throw new Error("The claim was not refused");
      },
      (error: unknown) => error as ApplicationFailure,
    );
    const preClaimFailure = failure.details![0] as PreClaimFailureDetail;
    return await activities.failSessionAttempt({
      ...scope,
      sessionId,
      attemptId: crypto.randomUUID(),
      workflowId: `session-${sessionId}`,
      retryDelayMs: 1,
      preClaimFailureDisposition: preClaimFailure.disposition,
      preClaimFailure,
      trigger: { kind: "next" },
      error: "refused",
    } as Parameters<typeof activities.failSessionAttempt>[0]);
  };
  const events = async () => await listSessionEvents(client.db, scope.workspaceId, sessionId);
  const approve = async () => {
    const asked = (await events()).find((event) => event.type === "session.requiresAction");
    const [approval] = (asked!.payload as { approvals: Array<{ id: string }> }).approvals;
    const accepted = await acceptSessionApprovalDecision(client.db, {
      ...scope,
      sessionId,
      subjectId: colleague.subjectId,
      payload: { approvalId: approval!.id, decision: "approve" },
    });
    if (accepted.action !== "accepted") throw new Error(`Not approved: ${accepted.action}`);
    return accepted.event.id;
  };
  /** The one update dropped: its timeline event, the log line and the count. */
  const expectDroppedOnce = async (updateId: string) => {
    const timeline = await events();
    expect(timeline.filter((event) => event.type === "system.update.cancelled")).toMatchObject([
      {
        turnId: null,
        payload: {
          reason: "admission_refused",
          errorClass: "MessageSenderLeftWorkspaceError",
          updateIds: [updateId],
        },
      },
    ]);
    expect(timeline.some((event) => event.type === "turn.failed")).toBe(false);
    expect(
      warned.mock.calls.filter(([message]) => String(message).startsWith("Dropped a pending")),
    ).toEqual([
      [
        "Dropped a pending update that could not be admitted",
        {
          sessionId,
          workspaceId: scope.workspaceId,
          updateId,
          updateKind: "agent_message",
          errorClass: "MessageSenderLeftWorkspaceError",
        },
      ],
    ]);
    expect(
      counted.mock.calls
        .map(([metric]) => metric)
        .filter(({ name }) => name === "opengeni_worker_refused_system_updates_total"),
    ).toMatchObject([
      { labels: { kind: "agent_message", error_class: "MessageSenderLeftWorkspaceError" } },
    ]);
    expect(model.sent.join()).not.toContain("DIRECTION_OF_THE_PERSON");
  };
  return {
    model,
    attempt,
    refusedAttempt,
    approve,
    agentWrites,
    colleagueWrites,
    childResult,
    suspend,
    expectDroppedOnce,
    during: (work: () => Promise<void>) => {
      during = work;
    },
  };
}

describe("an agent's message for a suspended person", () => {
  test("is dropped when a colleague's answered turn goes on, which takes in the rest", async () => {
    const chat = await colleaguesChat([
      { output: [functionCall("gated", {}, "gated-call")] },
      { output: [assistantMessage("done")] },
    ]);
    const waiting = await chat.attempt();
    expect(waiting).toMatchObject({ status: "requires_action" });
    const updateId = await chat.agentWrites();
    const childSessionId = await chat.childResult(waiting.turnId!);
    await chat.suspend();
    expect(await chat.attempt(await chat.approve())).toMatchObject({ status: "idle" });
    expect(chat.model.sent).toHaveLength(2);
    expect(chat.model.sent[1]).toContain("GATED_RESULT");
    expect(chat.model.sent[1]).toContain(childSessionId);
    await chat.expectDroppedOnce(updateId);
  });

  test("leaves a colleague's running turn alone, and is dropped before their next one", async () => {
    const chat = await colleaguesChat([
      { output: [functionCall("something_happens", {}, "plain-call")] },
      { output: [assistantMessage("done")] },
      { output: [assistantMessage("next done")] },
    ]);
    let updateId = "";
    chat.during(async () => {
      updateId = await chat.agentWrites();
      await chat.suspend();
      await chat.colleagueWrites("NEXT_QUESTION");
    });
    expect(await chat.attempt()).toMatchObject({ status: "idle" });
    expect(chat.model.sent).toHaveLength(2);
    expect(await chat.refusedAttempt()).toEqual({ action: "stale" });
    expect(await chat.attempt()).toMatchObject({ status: "idle" });
    expect(chat.model.sent).toHaveLength(3);
    expect(chat.model.sent[2]).toContain("NEXT_QUESTION");
    await chat.expectDroppedOnce(updateId);
  });
});
