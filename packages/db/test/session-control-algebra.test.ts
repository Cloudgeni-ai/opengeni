import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  adoptConnectedMachineSessionBackgroundCommand,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  evaluateSessionControl,
  initializeSessionStartAtomically,
  listOutstandingSessionSystemUpdates,
  listSessionEvents,
  peekSessionWork,
  listWorkspaceControlEvents,
  markSessionAttemptQuiesced,
  mutateSessionControlInTransaction,
  mutateWorkspaceControlInTransaction,
  SessionBackgroundCommandAdoptionFencedError,
  SessionCommandIdempotencyError,
  SessionControlInvariantError,
  settleSessionAttemptInterruptions,
  settleConnectedMachineSessionBackgroundCommand,
  withWorkspaceSessionActivityRls as withWorkspaceRls,
} from "../src/index";
import { listSessionBackgroundCommands } from "../src/session-background-commands/commands";
import { UNREACHABLE_MACHINE_STOP_REQUESTER } from "../src/session-background-commands/admission";
import * as schema from "../src/schema";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-control-algebra");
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
    accountExternalId: `account-${suffix}`,
    accountName: "Session control algebra",
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Session control algebra",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const root = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "root",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  const child = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    parentSessionId: root.id,
    initialMessage: "child",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  return { grant, root, child };
}

async function claimAttempt(fixtureValue: Awaited<ReturnType<typeof fixture>>, sessionId: string) {
  await initializeSessionStartAtomically(client.db, {
    accountId: fixtureValue.grant.accountId,
    workspaceId: fixtureValue.grant.workspaceId!,
    sessionId,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, fixtureValue.grant.workspaceId!, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`could not claim fixture: ${claimed.reason}`);
  return { attemptId, turn: claimed.turn };
}

async function control(
  fixtureValue: Awaited<ReturnType<typeof fixture>>,
  sessionId: string,
  action: "pause" | "resume",
  operationKey = crypto.randomUUID(),
  reason?: string,
) {
  return await withWorkspaceRls(client.db, fixtureValue.grant.workspaceId!, async (db) =>
    mutateSessionControlInTransaction(db, {
      accountId: fixtureValue.grant.accountId,
      workspaceId: fixtureValue.grant.workspaceId!,
      sessionId,
      actor: { type: "human", subjectId: fixtureValue.grant.subjectId },
      operationKey,
      action,
      ...(reason === undefined ? {} : { reason }),
    }),
  );
}

describe("recursive session control algebra", () => {
  test("an operation abandoned on an unreachable machine is recorded for stopping without new model input", async () => {
    const value = await fixture();
    const attempt = await claimAttempt(value, value.root.id);
    const enrollmentId = crypto.randomUUID();
    const connectionInstanceId = "launch-instance-unreachable";
    const base = {
      accountId: value.grant.accountId,
      workspaceId: value.grant.workspaceId!,
      sessionId: value.root.id,
      turnId: attempt.turn.id,
      executionGeneration: attempt.turn.executionGeneration,
      attemptId: attempt.attemptId,
      controlWorkspaceId: value.grant.workspaceId!,
      enrollmentId,
      connectionInstanceId,
      command: "sleep 600",
    };
    // Pause fences ordinary adoption, but must not leave a stop obligation with
    // a turn that can no longer stop it.
    await control(value, value.root.id, "pause");
    await expect(
      adoptConnectedMachineSessionBackgroundCommand(client.db, {
        ...base,
        commandId: crypto.randomUUID(),
        opId: "background-op-paused",
      }),
    ).rejects.toBeInstanceOf(SessionBackgroundCommandAdoptionFencedError);
    const commandId = crypto.randomUUID();
    const opId = "background-op-unreachable";
    const abandoned = await adoptConnectedMachineSessionBackgroundCommand(client.db, {
      ...base,
      commandId,
      opId,
      abandoned: true,
    });
    expect(abandoned).toMatchObject({ id: commandId, state: "stopping" });
    expect(abandoned.cancelRequestedAt).not.toBeNull();
    const [row] = await withWorkspaceRls(client.db, value.grant.workspaceId!, async (db) =>
      db
        .select()
        .from(schema.sessionBackgroundCommands)
        .where(eq(schema.sessionBackgroundCommands.id, commandId)),
    );
    expect(row?.cancelRequestedBy).toBe(UNREACHABLE_MACHINE_STOP_REQUESTER);

    // Only proof that this exact attempt launched the operation is accepted.
    await expect(
      adoptConnectedMachineSessionBackgroundCommand(client.db, {
        ...base,
        attemptId: crypto.randomUUID(),
        commandId: crypto.randomUUID(),
        opId: "background-op-foreign",
        abandoned: true,
      }),
    ).rejects.toBeInstanceOf(SessionBackgroundCommandAdoptionFencedError);

    // The model already saw this action fail; the stop result is audit only.
    const settled = await settleConnectedMachineSessionBackgroundCommand(client.db, {
      accountId: value.grant.accountId,
      workspaceId: value.grant.workspaceId!,
      sessionId: value.root.id,
      commandId,
      controlWorkspaceId: value.grant.workspaceId!,
      enrollmentId,
      connectionInstanceId,
      opId,
      outcome: "exited",
      exitCode: 130,
      reason: "op_cancelled",
    });
    expect(settled?.command).toMatchObject({ id: commandId, state: "exited" });
    expect(settled?.events.map((event) => event.type)).toEqual(["session.command.finished"]);
    expect(
      await listOutstandingSessionSystemUpdates(client.db, value.grant.workspaceId!, value.root.id),
    ).toEqual([]);
  });

  test("terminal command proof atomically retains one input without waking an idle session", async () => {
    const value = await fixture();
    const attempt = await claimAttempt(value, value.root.id);
    const commandId = crypto.randomUUID();
    const enrollmentId = crypto.randomUUID();
    const connectionInstanceId = "launch-instance-terminal";
    const opId = "background-op-terminal";
    await adoptConnectedMachineSessionBackgroundCommand(client.db, {
      accountId: value.grant.accountId,
      workspaceId: value.grant.workspaceId!,
      sessionId: value.root.id,
      turnId: attempt.turn.id,
      executionGeneration: attempt.turn.executionGeneration,
      attemptId: attempt.attemptId,
      commandId,
      controlWorkspaceId: value.grant.workspaceId!,
      enrollmentId,
      connectionInstanceId,
      opId,
      command: "printf done",
    });
    const listInput = {
      accountId: value.grant.accountId,
      workspaceId: value.grant.workspaceId!,
      sessionId: value.root.id,
    };
    expect(
      (await listSessionBackgroundCommands(client.db, { ...listInput, activeOnly: true })).map(
        (item) => item.id,
      ),
    ).toEqual([commandId]);
    expect(
      await listSessionBackgroundCommands(client.db, {
        ...listInput,
        sessionId: value.child.id,
        activeOnly: true,
      }),
    ).toEqual([]);
    const turnSettlement = await applySessionTurnSettlement(client.db, value.grant.workspaceId!, {
      sessionId: value.root.id,
      turnId: attempt.turn.id,
      triggerEventId: attempt.turn.triggerEventId,
      attemptId: attempt.attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { output: "command started" } }],
    });
    expect(turnSettlement.action).toBe("settled");

    const multibyteReason = "é".repeat(512);
    const terminal = await settleConnectedMachineSessionBackgroundCommand(client.db, {
      accountId: value.grant.accountId,
      workspaceId: value.grant.workspaceId!,
      sessionId: value.root.id,
      commandId,
      controlWorkspaceId: value.grant.workspaceId!,
      enrollmentId,
      connectionInstanceId,
      opId,
      outcome: "exited",
      exitCode: 0,
      reason: multibyteReason,
    });
    expect(terminal?.command).toMatchObject({ id: commandId, state: "exited", exitCode: 0 });
    expect(
      await listSessionBackgroundCommands(client.db, { ...listInput, activeOnly: true }),
    ).toEqual([]);
    expect(await listSessionBackgroundCommands(client.db, listInput)).toHaveLength(1);
    expect(terminal?.events.map((event) => event.type)).toEqual([
      "session.command.finished",
      "system.update.pending",
    ]);
    expect(await peekSessionWork(client.db, value.grant.workspaceId!, value.root.id)).toEqual({
      kind: "idle",
    });
    const updates = await listOutstandingSessionSystemUpdates(
      client.db,
      value.grant.workspaceId!,
      value.root.id,
    );
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      kind: "background_command_result",
      classification: "success",
      summary: "printf done: completed successfully.",
      payload: {
        type: "background_command_result",
        commandId,
        state: "exited",
        exitCode: 0,
        reason: "é".repeat(256),
        outputLocator: { eventType: "sandbox.command.output.delta", commandId },
      },
    });

    expect(
      await settleConnectedMachineSessionBackgroundCommand(client.db, {
        accountId: value.grant.accountId,
        workspaceId: value.grant.workspaceId!,
        sessionId: value.root.id,
        commandId,
        controlWorkspaceId: value.grant.workspaceId!,
        enrollmentId,
        connectionInstanceId,
        opId,
        outcome: "exited",
        exitCode: 0,
        reason: multibyteReason,
      }),
    ).toBeNull();
    const events = await listSessionEvents(client.db, value.grant.workspaceId!, value.root.id);
    expect(events.filter((event) => event.type === "session.command.finished")).toHaveLength(1);
    expect(events.filter((event) => event.type === "system.update.pending")).toHaveLength(1);
  });

  test("command proof on a failed session keeps terminal audit without reopening model input", async () => {
    const value = await fixture();
    const attempt = await claimAttempt(value, value.root.id);
    const commandId = crypto.randomUUID();
    const enrollmentId = crypto.randomUUID();
    const connectionInstanceId = "launch-instance-failed";
    const opId = "background-op-failed";
    await adoptConnectedMachineSessionBackgroundCommand(client.db, {
      accountId: value.grant.accountId,
      workspaceId: value.grant.workspaceId!,
      sessionId: value.root.id,
      turnId: attempt.turn.id,
      executionGeneration: attempt.turn.executionGeneration,
      attemptId: attempt.attemptId,
      commandId,
      controlWorkspaceId: value.grant.workspaceId!,
      enrollmentId,
      connectionInstanceId,
      opId,
      command: "printf done",
    });
    const failed = await applySessionTurnSettlement(client.db, value.grant.workspaceId!, {
      sessionId: value.root.id,
      turnId: attempt.turn.id,
      triggerEventId: attempt.turn.triggerEventId,
      attemptId: attempt.attemptId,
      turnStatus: "failed",
      sessionStatus: "failed",
      activeTurnId: null,
      events: [{ type: "turn.failed", payload: { error: "fixture failure" } }],
    });
    expect(failed.action).toBe("settled");

    const terminal = await settleConnectedMachineSessionBackgroundCommand(client.db, {
      accountId: value.grant.accountId,
      workspaceId: value.grant.workspaceId!,
      sessionId: value.root.id,
      commandId,
      controlWorkspaceId: value.grant.workspaceId!,
      enrollmentId,
      connectionInstanceId,
      opId,
      outcome: "lost",
      exitCode: null,
      reason: "provider_instance_lost",
    });
    expect(terminal?.command).toMatchObject({ id: commandId, state: "lost" });
    expect(terminal?.events.map((event) => event.type)).toEqual(["session.command.finished"]);
    expect(
      await listOutstandingSessionSystemUpdates(client.db, value.grant.workspaceId!, value.root.id),
    ).toEqual([]);
  });

  test("Pause atomically stops adopted commands in the selected subtree; Resume never revives them", async () => {
    const value = await fixture();
    for (const [index, sessionId] of [value.root.id, value.child.id].entries()) {
      const attempt = await claimAttempt(value, sessionId);
      await adoptConnectedMachineSessionBackgroundCommand(client.db, {
        accountId: value.grant.accountId,
        workspaceId: value.grant.workspaceId!,
        sessionId,
        turnId: attempt.turn.id,
        executionGeneration: attempt.turn.executionGeneration,
        attemptId: attempt.attemptId,
        commandId: crypto.randomUUID(),
        controlWorkspaceId: value.grant.workspaceId!,
        enrollmentId: crypto.randomUUID(),
        connectionInstanceId: `launch-instance-${index}`,
        opId: `background-op-${index}`,
        command: "sleep 60",
      });
    }

    const paused = await control(value, value.root.id, "pause");
    expect(paused.backgroundCommandCount).toBe(2);
    expect(paused.control.backgroundCommandSettlement).toEqual({
      state: "stopping",
      commandCount: 2,
    });
    for (const sessionId of [value.root.id, value.child.id]) {
      const commands = await listSessionBackgroundCommands(client.db, {
        accountId: value.grant.accountId,
        workspaceId: value.grant.workspaceId!,
        sessionId,
        activeOnly: true,
      });
      expect(commands).toHaveLength(1);
      expect(commands[0]).toMatchObject({ state: "stopping" });
    }

    const resumed = await control(value, value.root.id, "resume");
    expect(resumed.backgroundCommandCount).toBe(0);
    expect(resumed.control).toMatchObject({
      state: "active",
      backgroundCommandSettlement: { state: "stopping", commandCount: 2 },
    });
    for (const sessionId of [value.root.id, value.child.id]) {
      const commands = await listSessionBackgroundCommands(client.db, {
        accountId: value.grant.accountId,
        workspaceId: value.grant.workspaceId!,
        sessionId,
      });
      expect(commands[0]).toMatchObject({ state: "stopping" });
    }
  });

  test("Pause committed before adoption fences the stale launching attempt", async () => {
    const value = await fixture();
    const attempt = await claimAttempt(value, value.child.id);
    await control(value, value.root.id, "pause");

    await expect(
      adoptConnectedMachineSessionBackgroundCommand(client.db, {
        accountId: value.grant.accountId,
        workspaceId: value.grant.workspaceId!,
        sessionId: value.child.id,
        turnId: attempt.turn.id,
        executionGeneration: attempt.turn.executionGeneration,
        attemptId: attempt.attemptId,
        commandId: crypto.randomUUID(),
        controlWorkspaceId: value.grant.workspaceId!,
        enrollmentId: crypto.randomUUID(),
        connectionInstanceId: "launch-instance-after-pause",
        opId: "background-op-after-pause",
        command: "sleep 60",
      }),
    ).rejects.toBeInstanceOf(SessionBackgroundCommandAdoptionFencedError);
    expect(
      await listSessionBackgroundCommands(client.db, {
        accountId: value.grant.accountId,
        workspaceId: value.grant.workspaceId!,
        sessionId: value.child.id,
      }),
    ).toHaveLength(0);
  });

  test("a descendant Resume crosses an ancestor Pause and a later ancestor Pause wins", async () => {
    const value = await fixture();
    expect(
      await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
        evaluateSessionControl(db, value.grant.workspaceId!, value.child.id),
      ),
    ).toMatchObject({ state: "active", directState: "active", blockers: [] });

    await control(value, value.root.id, "pause");
    const blocked = await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
      evaluateSessionControl(db, value.grant.workspaceId!, value.child.id),
    );
    expect(blocked).toMatchObject({
      state: "paused",
      primaryBlocker: { kind: "session", sessionId: value.root.id },
    });

    const resumed = await control(value, value.child.id, "resume");
    expect(resumed.control).toMatchObject({
      state: "active",
      directState: "active",
      override: { rootSessionId: value.child.id },
    });
    expect(
      await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
        evaluateSessionControl(db, value.grant.workspaceId!, value.root.id),
      ),
    ).toMatchObject({ state: "paused" });

    const pausedAgain = await control(value, value.root.id, "pause");
    expect(pausedAgain.outcome).toBe("changed");
    expect(
      await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
        evaluateSessionControl(db, value.grant.workspaceId!, value.child.id),
      ),
    ).toMatchObject({
      state: "paused",
      primaryBlocker: { kind: "session", sessionId: value.root.id },
    });
  });

  test("a child Pause under inherited Pause installs a narrower blocker", async () => {
    const value = await fixture();
    await control(value, value.root.id, "pause");

    const childPause = await control(value, value.child.id, "pause");
    expect(childPause).toMatchObject({
      outcome: "changed",
      control: {
        state: "paused",
        directState: "paused",
        primaryBlocker: { kind: "session", sessionId: value.child.id },
      },
    });

    await control(value, value.root.id, "resume");
    expect(
      await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
        evaluateSessionControl(db, value.grant.workspaceId!, value.child.id),
      ),
    ).toMatchObject({
      state: "paused",
      primaryBlocker: { kind: "session", sessionId: value.child.id },
    });
  });

  test("fresh desired-state repeats are unchanged and exact retries stay replayed", async () => {
    const value = await fixture();

    const firstPause = await control(value, value.root.id, "pause");
    expect(firstPause.outcome).toBe("changed");
    const repeatedPauseKey = crypto.randomUUID();
    const repeatedPause = await control(value, value.root.id, "pause", repeatedPauseKey);
    expect(repeatedPause).toMatchObject({
      outcome: "unchanged",
      replay: false,
      sessionControlEventId: null,
      workspaceControlEventId: null,
      interruptionCount: 0,
      wakeCount: 0,
    });
    expect(repeatedPause.receipt.appliedControlRevision).toBeNull();
    const replayedPause = await control(value, value.root.id, "pause", repeatedPauseKey);
    expect(replayedPause).toMatchObject({
      outcome: "replayed",
      replay: true,
      sessionControlEventId: null,
      workspaceControlEventId: null,
    });
    expect(replayedPause.receipt.id).toBe(repeatedPause.receipt.id);

    const firstResume = await control(value, value.root.id, "resume");
    expect(firstResume.outcome).toBe("changed");
    const repeatedResume = await control(value, value.root.id, "resume");
    expect(repeatedResume).toMatchObject({
      outcome: "unchanged",
      replay: false,
      sessionControlEventId: null,
      workspaceControlEventId: null,
      wakeCount: 0,
    });

    expect(
      (await listWorkspaceControlEvents(client.db, value.grant.workspaceId!, 0, 10)).map(
        (event) => event.action,
      ),
    ).toEqual(["pause", "resume"]);
  });

  test("Pause creates exact live-attempt interruptions without application-side descendant IDs", async () => {
    const value = await fixture();
    const attemptId = crypto.randomUUID();
    await withWorkspaceRls(client.db, value.grant.workspaceId!, async (db) => {
      const [turn] = await db
        .insert(schema.sessionTurns)
        .values({
          accountId: value.grant.accountId,
          workspaceId: value.grant.workspaceId!,
          sessionId: value.child.id,
          triggerEventId: crypto.randomUUID(),
          temporalWorkflowId: `session-${value.child.id}`,
          status: "running",
          source: "user",
          position: 1,
          prompt: "running",
          resources: [],
          tools: [],
          model: "scripted-model",
          reasoningEffort: "low",
          sandboxBackend: "none",
          executionGeneration: 1,
          activeAttemptId: attemptId,
        })
        .returning();
      const [sessionAuthority] = await db
        .select({
          authorityEpoch: schema.sessions.authorityEpoch,
          authorityVisibility: schema.sessions.visibility,
          authorityOwnerOrganizationMembershipId: schema.sessions.ownerOrganizationMembershipId,
        })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, value.child.id));
      if (!sessionAuthority) throw new Error("Algebra test session authority snapshot missing");
      await db
        .update(schema.sessions)
        .set({ activeTurnId: turn!.id, status: "running" })
        .where(eq(schema.sessions.id, value.child.id));
      await db.insert(schema.sessionTurnAttempts).values({
        id: attemptId,
        accountId: value.grant.accountId,
        workspaceId: value.grant.workspaceId!,
        sessionId: value.child.id,
        turnId: turn!.id,
        executionGeneration: 1,
        state: "running",
        temporalWorkflowId: `session-${value.child.id}`,
        temporalWorkflowRunId: `run-${attemptId}`,
        temporalActivityId: `activity-${attemptId}`,
        verifiedControlRevision: 0,
        authorityEpoch: sessionAuthority.authorityEpoch,
        authorityVisibility: sessionAuthority.authorityVisibility,
        authorityOwnerOrganizationMembershipId:
          sessionAuthority.authorityOwnerOrganizationMembershipId,
        mcpApprovalPolicies: {},
      });
    });

    const paused = await control(value, value.root.id, "pause");
    expect(paused.interruptionCount).toBe(1);
    expect(paused.control).toMatchObject({
      state: "paused",
      settlement: {
        state: "stopping",
        attemptCount: 1,
        interruptionPendingCount: 1,
        quiescencePendingCount: 0,
      },
    });
    const interruptions = await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
      db
        .select()
        .from(schema.sessionAttemptInterruptions)
        .where(
          and(
            eq(schema.sessionAttemptInterruptions.workspaceId, value.grant.workspaceId!),
            eq(schema.sessionAttemptInterruptions.attemptId, attemptId),
          ),
        ),
    );
    expect(interruptions).toHaveLength(1);
    expect(interruptions[0]).toMatchObject({
      sessionId: value.child.id,
      attemptId,
      kind: "session_pause",
      state: "pending",
    });

    const repeatedPause = await control(value, value.root.id, "pause");
    expect(repeatedPause).toMatchObject({
      outcome: "unchanged",
      interruptionCount: 0,
      wakeCount: 0,
    });
    expect(
      await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
        db
          .select()
          .from(schema.sessionAttemptInterruptions)
          .where(eq(schema.sessionAttemptInterruptions.attemptId, attemptId)),
      ),
    ).toHaveLength(1);

    const settled = await settleSessionAttemptInterruptions(
      client.db,
      value.grant.workspaceId!,
      value.child.id,
      attemptId,
    );
    expect(settled).toMatchObject({
      action: "paused",
      attemptId,
      outcome: "interrupted_recoverable",
    });
    expect(
      await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
        evaluateSessionControl(db, value.grant.workspaceId!, value.child.id),
      ),
    ).toMatchObject({
      settlement: {
        state: "stopping",
        attemptCount: 1,
        interruptionPendingCount: 0,
        quiescencePendingCount: 1,
      },
    });
    const [recovering] = await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
      db.select().from(schema.sessionTurns).where(eq(schema.sessionTurns.id, settled.turnId!)),
    );
    expect(recovering).toMatchObject({ status: "recovering", activeAttemptId: null });

    await control(value, value.child.id, "resume");
    const resumedAttemptId = crypto.randomUUID();
    const claimInput = {
      sessionId: value.child.id,
      workflowId: `session-${value.child.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: resumedAttemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" as const },
    };
    const blocked = await claimSessionWorkForAttempt(
      client.db,
      value.grant.workspaceId!,
      claimInput,
    );
    expect(blocked).toEqual({ action: "unclaimed", reason: "control-pending" });

    await markSessionAttemptQuiesced(client.db, {
      workspaceId: value.grant.workspaceId!,
      sessionId: value.child.id,
      attemptId,
      temporalWorkflowId: `session-${value.child.id}`,
    });
    expect(
      await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
        evaluateSessionControl(db, value.grant.workspaceId!, value.child.id),
      ),
    ).toMatchObject({ settlement: null });
    const resumed = await claimSessionWorkForAttempt(
      client.db,
      value.grant.workspaceId!,
      claimInput,
    );
    expect(resumed).toMatchObject({ action: "claimed", turn: { id: settled.turnId } });
  });

  test("same operation replays and different input under the key writes nothing", async () => {
    const value = await fixture();
    const operationKey = crypto.randomUUID();
    const first = await control(value, value.root.id, "pause", operationKey);
    const replay = await control(value, value.root.id, "pause", operationKey);
    expect(replay.replay).toBe(true);
    expect(replay.receipt.id).toBe(first.receipt.id);
    await expect(
      control(value, value.root.id, "pause", operationKey, "different request"),
    ).rejects.toBeInstanceOf(SessionCommandIdempotencyError);
  });

  test("selected Resume crosses Workspace Pause until the next Workspace Pause", async () => {
    const value = await fixture();
    const workspaceControl = async (action: "pause" | "resume") =>
      await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
        mutateWorkspaceControlInTransaction(db, {
          accountId: value.grant.accountId,
          workspaceId: value.grant.workspaceId!,
          actor: { type: "human", subjectId: value.grant.subjectId },
          operationKey: crypto.randomUUID(),
          action,
        }),
      );

    const firstPause = await workspaceControl("pause");
    expect(firstPause.outcome).toBe("changed");
    const repeatedPause = await workspaceControl("pause");
    expect(repeatedPause).toMatchObject({
      outcome: "unchanged",
      workspaceControlEventId: null,
      wakeCount: 0,
    });
    expect(
      await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
        evaluateSessionControl(db, value.grant.workspaceId!, value.child.id),
      ),
    ).toMatchObject({ state: "paused", primaryBlocker: { kind: "workspace" } });
    await control(value, value.child.id, "resume");
    expect(
      await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
        evaluateSessionControl(db, value.grant.workspaceId!, value.child.id),
      ),
    ).toMatchObject({ state: "active" });
    expect(
      await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
        evaluateSessionControl(db, value.grant.workspaceId!, value.root.id),
      ),
    ).toMatchObject({ state: "paused", primaryBlocker: { kind: "workspace" } });

    const invalidatingPause = await workspaceControl("pause");
    expect(invalidatingPause.outcome).toBe("changed");
    expect(
      await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
        evaluateSessionControl(db, value.grant.workspaceId!, value.child.id),
      ),
    ).toMatchObject({ state: "paused", primaryBlocker: { kind: "workspace" } });
    expect(
      (await listWorkspaceControlEvents(client.db, value.grant.workspaceId!, 0, 10)).map(
        (event) => ({ revision: event.revision, scope: event.scope, action: event.action }),
      ),
    ).toEqual([
      { revision: 1, scope: "workspace", action: "pause" },
      { revision: 2, scope: "session", action: "resume" },
      { revision: 3, scope: "workspace", action: "pause" },
    ]);
  });

  test("advancing a repaired workspace frontier preserves inherited pauses and resume overrides", async () => {
    const value = await fixture();
    const workspaceId = value.grant.workspaceId!;
    await withWorkspaceRls(client.db, workspaceId, (db) =>
      mutateWorkspaceControlInTransaction(db, {
        accountId: value.grant.accountId,
        workspaceId,
        actor: { type: "human", subjectId: value.grant.subjectId },
        operationKey: crypto.randomUUID(),
        action: "pause",
      }),
    );
    await control(value, value.child.id, "resume");
    // Same cursor-only update as migration 0505; no pause revision is rewritten.
    await withWorkspaceRls(client.db, workspaceId, (db) =>
      db
        .update(schema.workspaceInferenceControls)
        .set({ revision: 6741 })
        .where(eq(schema.workspaceInferenceControls.workspaceId, workspaceId)),
    );
    expect(
      await withWorkspaceRls(client.db, workspaceId, (db) =>
        evaluateSessionControl(db, workspaceId, value.root.id),
      ),
    ).toMatchObject({
      state: "paused",
      controlVersion: 6741,
      primaryBlocker: { kind: "workspace", revision: 1 },
    });
    expect(
      await withWorkspaceRls(client.db, workspaceId, (db) =>
        evaluateSessionControl(db, workspaceId, value.child.id),
      ),
    ).toMatchObject({
      state: "active",
      controlVersion: 6741,
      override: { rootSessionId: value.child.id, revision: 2 },
    });
    await control(value, value.root.id, "pause");
    expect(
      await withWorkspaceRls(client.db, workspaceId, (db) =>
        evaluateSessionControl(db, workspaceId, value.child.id),
      ),
    ).toMatchObject({ state: "paused", controlVersion: 6742 });
  });

  test("missing mandatory workspace control fails closed", async () => {
    const value = await fixture();
    await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
      db
        .delete(schema.workspaceInferenceControls)
        .where(eq(schema.workspaceInferenceControls.workspaceId, value.grant.workspaceId!)),
    );
    await expect(
      withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
        evaluateSessionControl(db, value.grant.workspaceId!, value.root.id),
      ),
    ).rejects.toBeInstanceOf(SessionControlInvariantError);
  });
});
