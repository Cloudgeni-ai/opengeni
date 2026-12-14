import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  appendSessionEventsForTurnAttempt,
  appendSessionHistoryItems,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  listSessionEvents,
  readCommittedTurnFinalAnswer,
  requestSessionTurnRecovery,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
} from "../src/index";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
setDefaultTimeout(30_000);
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-turn-final-answer");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function fixture() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "final-answer",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "final-answer",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await withWorkspaceSubjectSessionActivityRls(client.db, workspaceId, grant.subjectId, (db) =>
    submitHumanPromptInTransaction(db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
      actor: { type: "human", subjectId: grant.subjectId },
      operationKey: crypto.randomUUID(),
      delivery: "send",
      text: "What is the answer?",
      resources: [],
      reasoningEffortFallback: "medium",
      source: "user",
    }),
  );
  const claim = async () => {
    const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`not claimed: ${claimed.action}`);
    return claimed.turn;
  };
  type Turn = Awaited<ReturnType<typeof claim>>;
  const append = async (turn: Turn, events: Array<{ type: string; payload: unknown }>) =>
    await appendSessionEventsForTurnAttempt(
      client.db,
      workspaceId,
      session.id,
      turn.id,
      turn.executionGeneration,
      turn.activeAttemptId!,
      events as Parameters<typeof appendSessionEventsForTurnAttempt>[6],
    );
  const appendHistory = async (turn: Turn, position: number, item: Record<string, unknown>) =>
    expect(
      await appendSessionHistoryItems(client.db, {
        accountId: grant.accountId,
        workspaceId,
        sessionId: session.id,
        turnId: turn.id,
        expectedExecutionGeneration: turn.executionGeneration,
        expectedAttemptId: turn.activeAttemptId!,
        items: [{ position, item }],
      }),
    ).toBe(true);
  const recover = async (turn: Turn) => {
    const recovery = await requestSessionTurnRecovery(client.db, workspaceId, {
      sessionId: session.id,
      turnId: turn.id,
      triggerEventId: turn.triggerEventId,
      attemptId: turn.activeAttemptId!,
      reason: "provider_unavailable",
      providerRecoveryCount: 1,
    });
    expect(recovery.action).toBe("recovering");
  };
  const messages = async (turnId: string) =>
    (await listSessionEvents(client.db, workspaceId, session.id, 0, 500))
      .filter(
        (event) =>
          event.type === "agent.message.completed" &&
          event.turnId === turnId &&
          event.turnAssociation !== "late_rejected",
      )
      .map((event) => (event.payload as { text: string }).text);
  const committedAnswer = async (turnId: string) =>
    await readCommittedTurnFinalAnswer(client.db, {
      workspaceId,
      sessionId: session.id,
      turnId,
    });
  return {
    workspaceId,
    session,
    claim,
    append,
    appendHistory,
    recover,
    messages,
    committedAnswer,
  };
}

const assistant = (text: string) => ({
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text }],
});

describe("a turn's final answer is written once", () => {
  test("a retried, recovered or settlement copy of the answer does not append it again", async () => {
    const f = await fixture();
    const first = await f.claim();
    const answer = {
      type: "agent.message.completed" as const,
      payload: { text: "The answer is 42." },
    };
    expect((await f.append(first, [answer])).events).toHaveLength(1);
    // The same write retried after its commit acknowledgement was lost.
    const retried = await f.append(first, [answer]);
    expect(retried.accepted).toBe(true);
    expect(retried.events).toHaveLength(0);
    // The attempt is interrupted before it settles; its replacement repeats
    // the committed answer, then settles with a phase-less copy of it.
    await f.recover(first);
    const second = await f.claim();
    expect(second.executionGeneration).toBe(first.executionGeneration + 1);
    expect((await f.append(second, [answer])).events).toHaveLength(0);
    const settled = await applySessionTurnSettlement(client.db, f.workspaceId, {
      sessionId: f.session.id,
      turnId: second.id,
      triggerEventId: second.triggerEventId,
      attemptId: second.activeAttemptId!,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [
        answer,
        { type: "turn.completed", payload: { output: "The answer is 42." } },
        { type: "session.status.changed", payload: { status: "idle" } },
      ],
    });
    expect(settled.action).toBe("settled");
    expect(settled.events.map((event) => event.type)).not.toContain("agent.message.completed");
    expect(await f.messages(first.id)).toEqual(["The answer is 42."]);
  });

  test("a repeat is dropped; commentary, a different answer and an answer to a steer are kept", async () => {
    const f = await fixture();
    const turn = await f.claim();
    const message = (text: string, phase?: string) => ({
      type: "agent.message.completed",
      payload: phase ? { text, phase } : { text },
    });
    await f.append(turn, [message("Looking into it.", "commentary")]);
    await f.append(turn, [message("Looking into it.", "commentary")]);
    await f.append(turn, [message("Looking into it.")]);
    await f.append(turn, [message("Done: it is 42.")]);
    await f.append(turn, [message("Done: it is 42."), message("Anything else?")]);
    // A steer read by the running turn is new input: the same answer to it
    // is a new reply.
    await f.append(turn, [{ type: "user.message", payload: { text: "Say it again" } }]);
    await f.append(turn, [message("Anything else?")]);
    expect(await f.messages(turn.id)).toEqual([
      "Looking into it.",
      "Looking into it.",
      "Looking into it.",
      "Done: it is 42.",
      "Anything else?",
      "Anything else?",
    ]);
  });

  test("a committed answer is read only when the turn's conversation ends with the shown answer", async () => {
    const f = await fixture();
    const turn = await f.claim();
    // Nothing committed yet.
    expect(await f.committedAnswer(turn.id)).toBeNull();
    // The answer in history but not yet shown: run again.
    await f.appendHistory(turn, 1_000, assistant("Checking the files."));
    expect(await f.committedAnswer(turn.id)).toBeNull();
    // Shown, then the model went on to call a tool: the run had not ended.
    await f.append(turn, [
      { type: "agent.message.completed", payload: { text: "Checking the files." } },
    ]);
    expect(await f.committedAnswer(turn.id)).toBe("Checking the files.");
    await f.appendHistory(turn, 1_001, {
      type: "function_call",
      callId: "call-1",
      name: "exec_command",
      arguments: "{}",
    });
    expect(await f.committedAnswer(turn.id)).toBeNull();
    // The final answer, committed in history and shown.
    await f.appendHistory(turn, 1_002, {
      type: "function_call_result",
      callId: "call-1",
      name: "exec_command",
      status: "completed",
      output: { type: "text", text: "ok" },
    });
    await f.appendHistory(turn, 1_003, assistant("All files are fine."));
    expect(await f.committedAnswer(turn.id)).toBeNull();
    await f.append(turn, [
      { type: "agent.message.completed", payload: { text: "All files are fine." } },
    ]);
    expect(await f.committedAnswer(turn.id)).toBe("All files are fine.");
  });
});
