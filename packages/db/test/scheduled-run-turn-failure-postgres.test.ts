import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
} from "@opengeni/contracts";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { OWNER_TRIGGER_GUARD_PREFIX } from "../src/runtime-posture/maintenance-probes";
import {
  addSessionSystemUpdateWithSourceMutation,
  applySessionTurnSettlement,
  bindScheduledTaskRunSessionInTransaction,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createScheduledTask,
  createScheduledTaskRun,
  createSession,
  failSessionWorkBeforeAttemptClaim,
  getNestedAgentDepthDeploymentPolicy,
  getScheduledTargetSessionExecution,
  initializeSessionStartAtomically,
  listSessionEvents,
  peekSessionWork,
  refusedSystemUpdate,
  reviewScheduledTaskBlockers,
  settleScheduledTaskRunInTransaction,
  type ClaimSessionWorkForAttemptInput,
  type DbClient,
  type ScheduledTaskBlockerFacts,
} from "../src/index";
import * as schema from "../src/schema";

// A scheduled run settled by its turn keeps the turn's own failure, so the
// schedule's blocker review can tell a failure only a person can fix from one
// that clears by itself. Runs under production posture (non-BYPASSRLS owner,
// FORCE RLS), through the real settlement and its trigger.
let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("scheduled-run-turn-failure");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 4, searchPath: shared.schema });
}, 900_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

/** A schedule's dispatched run, waiting in its new chat. */
async function dispatchedScheduledRun() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "scheduled-run-turn-failure-test",
    accountExternalId: `account-${suffix}`,
    accountName: "Scheduled turn failure",
    workspaceExternalSource: "scheduled-run-turn-failure-test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Scheduled turn failure",
    subjectId: `user:creator-${suffix}`,
    subjectLabel: "Creator",
  });
  const grant = access.workspaceGrants[0]!;
  const task = await createScheduledTask(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    name: "Noon review",
    status: "active",
    schedule: { type: "calendar", hour: 12, minute: 0, timeZone: "UTC" },
    temporalScheduleId: `scheduled-turn-failure-${suffix}`,
    runMode: "new_session_per_run",
    overlapPolicy: "allow_concurrent",
    agentConfig: { prompt: "Review", resources: [], tools: [], metadata: {} },
    createdBy: { kind: "service", subjectId: "scheduler" },
    metadata: {},
  });
  const depthPolicy = await getNestedAgentDepthDeploymentPolicy(client.db);
  const runId = crypto.randomUUID();
  const run = await createScheduledTaskRun(client.db, {
    runId,
    workspaceId: task.workspaceId,
    taskId: task.id,
    taskAuthorityRevision: task.authorityRevision,
    taskExecutionDigest: task.executionDigest,
    triggerType: "scheduled",
    producerKey: `scheduled-turn-failure:${runId}`,
    acceptedExecutionSnapshot: {
      version: 1 as const,
      task,
      resolvedModel: "scripted-model",
      resolvedReasoningEffort: "medium" as const,
      resolvedLatencyMode: "standard" as const,
      resolvedSandboxBackend: "none" as const,
      resolvedSandboxOs: "linux" as const,
      resolvedTools: [],
      resolvedFirstPartyMcpTools: [...DEFAULT_FIRST_PARTY_MCP_TOOLS],
      resolvedFirstPartyMcpPermissions: [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS],
      resolvedVariableSet: null,
      resolvedRig: null,
      resolvedSlackBotConnection: null,
      targetSessionExecution: null,
      generatedSessionBinding: {
        createIdempotencyKey: `scheduled-task-run:${runId}`,
        effectiveMaxNestedAgentDepth: depthPolicy.maxNestedAgentDepth,
        nestedAgentDepthPolicySource: depthPolicy.policySource,
        codexCompactionMode: "portable" as const,
      },
      personalConnectionDelegations: [],
      personalResourceAuthoritySubjectId: null,
      causalHumanSubjectId: null,
      causalHumanAuthority: null,
      xaiProviderAccountAuthoritySnapshot: { version: 1 as const, scope: "workspace" as const },
      claudeProviderAccountAuthoritySnapshot: { version: 1 as const, scope: "workspace" as const },
      claudeAuthoritySubjectId: null,
      xaiAuthoritySubjectId: null,
      connectionAuthoritySubjectId: null,
      triggerInitiator: { kind: "service" as const, subjectId: "scheduler" },
      agentRunUsageIdempotencyKey: null,
      incidentPreflightRequired: false,
      alertOccurrenceLabels: null,
    },
  });
  const session = await createSession(client.db, {
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    initialMessage: "Review",
    resources: [],
    tools: [],
    firstPartyMcpTools: [...DEFAULT_FIRST_PARTY_MCP_TOOLS],
    firstPartyMcpPermissions: [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS],
    metadata: {
      model: "scripted-model",
      reasoningEffort: "medium",
      scheduledTaskId: task.id,
      scheduledTaskRunId: run.id,
      scheduledTaskRunMode: task.runMode,
    },
    createdBy: { kind: "service", subjectId: "scheduler", label: "OpenGeni scheduler" },
    createdByContext: { scheduledTaskId: task.id, scheduledTaskRunId: run.id },
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    sandboxOs: "linux",
    maxNestedAgentDepthOverride: null,
    frozenNestedAgentDepthPolicy: {
      effectiveMaxNestedAgentDepth: depthPolicy.maxNestedAgentDepth,
      nestedAgentDepthPolicySource: depthPolicy.policySource,
    },
    frozenCodexCompactionMode: "portable",
    allowNestedAgentDepthIncrease: true,
    subjectId: `scheduled_task:${task.id}`,
    createIdempotencyKey: `scheduled-task-run:${runId}`,
  });
  await bindScheduledTaskRunSessionInTransaction(client.db, {
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    runId: run.id,
    sessionId: session.id,
  });
  // As the scheduler starts it: the chat's first turn is the occurrence.
  await initializeSessionStartAtomically(client.db, {
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "medium",
    createdEventPayload: { scheduledTaskId: task.id, scheduledTaskRunId: run.id },
    deferInitialTurn: true,
    deferredStatus: "queued",
  });
  const delivered = await addSessionSystemUpdateWithSourceMutation(
    client.db,
    {
      accountId: task.accountId,
      workspaceId: task.workspaceId,
      sessionId: session.id,
      kind: "scheduled_occurrence",
      classification: "info",
      sourceId: run.id,
      dedupeKey: `scheduled-task-run:${run.id}`,
      summary: "Review",
      payload: {
        type: "scheduled_occurrence",
        text: "Review",
        scheduledTaskId: task.id,
        scheduledTaskRunId: run.id,
      },
      lineage: { scheduledTaskId: task.id, scheduledTaskRunId: run.id, causalHumanSubjectId: null },
      personalConnectionDelegations: [],
      xaiProviderAccountAuthoritySnapshot: { version: 1, scope: "workspace" },
      scheduledTaskRunId: run.id,
    },
    async (tx, wakeEventId) => {
      if (!wakeEventId) throw new Error("scheduled occurrence produced no wake event");
      await settleScheduledTaskRunInTransaction(tx, {
        workspaceId: task.workspaceId,
        runId: run.id,
        sessionId: session.id,
        triggerEventId: wakeEventId,
        status: "dispatched",
      });
    },
  );
  if (!delivered.added) throw new Error("scheduled occurrence was not delivered");
  return { task, run, session, updateId: delivered.update.id };
}

/** Such a run whose chat's first turn is running. */
async function runningScheduledTurn() {
  const { task, run, session } = await dispatchedScheduledRun();
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, task.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`turn was not claimed: ${claimed.action}`);
  const turn = claimed.turn;
  expect(turn.scheduledTaskRunId).toBe(run.id);
  const base = {
    sessionId: session.id,
    turnId: turn.id,
    triggerEventId: turn.triggerEventId,
    attemptId,
  };
  await applySessionTurnSettlement(client.db, task.workspaceId, {
    ...base,
    turnStatus: "running",
    sessionStatus: "running",
    activeTurnId: turn.id,
    events: [
      { type: "session.status.changed", payload: { status: "running" } },
      { type: "turn.started", payload: { triggerEventId: turn.triggerEventId } },
    ],
  });
  return { task, run, base };
}

async function settle(
  scheduled: Awaited<ReturnType<typeof runningScheduledTurn>>,
  outcome: { failed: Record<string, unknown> } | "completed",
) {
  const result = await applySessionTurnSettlement(client.db, scheduled.task.workspaceId, {
    ...scheduled.base,
    turnStatus: outcome === "completed" ? "completed" : "failed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [
      outcome === "completed"
        ? { type: "turn.completed", payload: {} }
        : { type: "turn.failed", payload: outcome.failed },
      { type: "session.status.changed", payload: { status: "idle" } },
    ],
  });
  expect(result.action).toBe("settled");
  const [row] = await shared.admin<
    Array<{ status: string; error: string | null; turn_failure: unknown }>
  >`
    select status, error, turn_failure from scheduled_task_runs where id = ${scheduled.run.id}`;
  let facts: ScheduledTaskBlockerFacts | null = null;
  await reviewScheduledTaskBlockers(
    client.db,
    scheduled.task.workspaceId,
    scheduled.task.id,
    (read) => {
      facts = read;
      return { kind: "none", reviewedRunId: null };
    },
  );
  return { row, runs: (facts as ScheduledTaskBlockerFacts | null)?.runs ?? [] };
}

describe("a scheduled run settled by its turn", () => {
  test("is settled by a trigger function that keeps the owner-trigger guard", async () => {
    const [routine] = await shared.admin<Array<{ source: string | null }>>`
      select p.prosrc as source from pg_catalog.pg_proc p
      where p.oid = pg_catalog.to_regprocedure(
        ${`${shared.schema}.settle_scheduled_run_from_terminal_turn()`})`;
    expect(routine?.source?.startsWith(OWNER_TRIGGER_GUARD_PREFIX)).toBe(true);
  });

  test("keeps the failed turn's code, recovery, refusal class and model", async () => {
    const scheduled = await runningScheduledTurn();
    const { row, runs } = await settle(scheduled, {
      failed: {
        error: "None of the Codex subscriptions available to this turn can run GPT-5.5.",
        code: "subscription_account_refused",
        retryable: false,
        refusal: "entitlement",
        model: "gpt-5.5",
        // As the plan-blocked failure is settled: the settlement stamps the
        // recoveryHint `user` from this marker.
        recovery: "user_message",
      },
    });
    expect(row).toEqual({
      status: "failed",
      // Unchanged, for every reader that knew only this.
      error: "scheduled_turn_failed",
      // Only the closed facts: never the copy.
      turn_failure: {
        code: "subscription_account_refused",
        recoveryHint: "user",
        refusal: "entitlement",
        model: "gpt-5.5",
      },
    });
    expect(runs[0]).toMatchObject({
      id: scheduled.run.id,
      error: "scheduled_turn_failed",
      turnFailure: {
        code: "subscription_account_refused",
        recoveryHint: "user",
        waitReason: null,
        refusal: "entitlement",
        model: "gpt-5.5",
      },
    });
  }, 120_000);

  test("keeps only closed, bounded facts, and nothing for a completed turn", async () => {
    const failed = await runningScheduledTurn();
    const { row } = await settle(failed, {
      failed: {
        error: "The usage limit was reached.",
        code: "codex_usage_limit_reached",
        retryable: true,
        refusal: { nested: true },
        model: 5,
        recoveryHint: "someday",
        waitReason: "w".repeat(500),
      },
    });
    // The settlement stamps the recovery a failure needs; an unknown hint
    // and other non-strings are dropped, and text is bounded.
    expect(row).toEqual({
      status: "failed",
      error: "scheduled_turn_failed",
      turn_failure: {
        code: "codex_usage_limit_reached",
        recoveryHint: "automatic",
        waitReason: "w".repeat(64),
      },
    });

    const long = await runningScheduledTurn();
    expect(
      (await settle(long, { failed: { error: "x", code: "c".repeat(500) } })).row?.turn_failure,
    ).toEqual({ code: "c".repeat(128), recoveryHint: "automatic" });

    // A failure without a code leaves the run exactly as before.
    const uncoded = await runningScheduledTurn();
    expect((await settle(uncoded, { failed: { error: "boom" } })).row).toEqual({
      status: "failed",
      error: "scheduled_turn_failed",
      turn_failure: null,
    });

    const completed = await runningScheduledTurn();
    const done = await settle(completed, "completed");
    expect(done.row).toEqual({ status: "succeeded", error: null, turn_failure: null });
    expect(done.runs[0]?.turnFailure).toBeNull();
  }, 120_000);
});

/** Changes rows as only a defect or an outside write could. */
async function rewrite(write: (tx: typeof shared.admin) => Promise<unknown>): Promise<void> {
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await write(tx as unknown as typeof shared.admin);
  });
}

async function claimFailure(
  workspaceId: string,
  sessionId: string,
  hooks: Pick<ClaimSessionWorkForAttemptInput, "validatePendingSystemUpdateAuthority"> = {},
): Promise<unknown> {
  return await claimSessionWorkForAttempt(client.db, workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    trigger: { kind: "next" },
    ...hooks,
  }).then(
    () => null,
    (error: unknown) => error,
  );
}

test("a scheduled run whose input can never be admitted fails, and its chat rests", async () => {
  const { task, run, session, updateId } = await dispatchedScheduledRun();
  // Its own stored accounts cannot be read.
  await rewrite(
    (tx) => tx`update session_system_updates
      set personal_connection_delegations = '[{"serverId":"broken"}]'::jsonb
      where id = ${updateId}`,
  );
  const refusal = await claimFailure(task.workspaceId, session.id);
  const refusedUpdate = refusedSystemUpdate(refusal);
  expect(refusedUpdate).toEqual({ id: updateId, kind: "scheduled_occurrence" });
  expect(
    await failSessionWorkBeforeAttemptClaim(client.db, task.workspaceId, {
      accountId: task.accountId,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      trigger: { kind: "next" },
      error: "Agent turn admission failed before attempt claim.",
      admissionFailure: { disposition: "permanent", code: "claim_invariant", errorClass: "Error" },
      refusedUpdate: refusedUpdate!,
    }),
  ).toMatchObject({ action: "refused" });
  const [row] = await shared.admin`select status from scheduled_task_runs where id = ${run.id}`;
  expect(row).toEqual({ status: "failed" });
  expect(await peekSessionWork(client.db, task.workspaceId, session.id)).toEqual({ kind: "idle" });
  const refused = (await listSessionEvents(client.db, task.workspaceId, session.id)).find(
    (event) => event.type === "system.update.cancelled",
  );
  expect(refused?.payload).toMatchObject({
    reason: "admission_refused",
    members: [{ id: updateId, kind: "scheduled_occurrence" }],
  });
}, 120_000);

test("a scheduled run whose chat changed while it was admitted doesn't blame the run", async () => {
  const { task, run, session } = await dispatchedScheduledRun();
  // The run was accepted for this chat as it is now.
  const target = await getScheduledTargetSessionExecution(client.db, task.workspaceId, session.id);
  await rewrite(
    (tx) => tx`update scheduled_task_runs run
      set accepted_execution_snapshot = accepted.snapshot,
        accepted_execution_digest =
          encode(sha256(convert_to(accepted.snapshot::text, 'UTF8')), 'hex')
      from (
        select id, jsonb_set(accepted_execution_snapshot, '{targetSessionExecution}',
          ${shared.admin.json(target as never)}) as snapshot
        from scheduled_task_runs where id = ${run.id}
      ) accepted
      where run.id = accepted.id`,
  );
  let changed = 0;
  // The claim compares the chat twice; it changes in between.
  const refusal = await claimFailure(task.workspaceId, session.id, {
    validatePendingSystemUpdateAuthority: async (tx) => {
      await tx.insert(schema.sessionMcpServers).values({
        accountId: task.accountId,
        workspaceId: task.workspaceId,
        sessionId: session.id,
        serverId: "added-later",
        url: "https://added-later.test/mcp",
      });
      changed += 1;
      return { action: "accept" };
    },
  });
  expect(changed).toBe(1);
  expect(String((refusal as Error).message)).toContain(
    "target execution session authority changed",
  );
  expect(refusedSystemUpdate(refusal)).toBeNull();
}, 120_000);
