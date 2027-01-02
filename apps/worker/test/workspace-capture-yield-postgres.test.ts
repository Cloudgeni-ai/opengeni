// The turn-end workspace capture yields when the session peek would start the
// next turn. Finalization polls `createTurnEndNextTurnProbe` from
// `captureWhileIdle` after the turn has settled, so each case starts from that
// real turn-end state: a settled turn, its wait if it declared one, and the
// input that arrives. Real PostgreSQL in the production RLS posture.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type postgres from "postgres";
import { sql } from "drizzle-orm";
import {
  acceptSessionHumanInputResponse,
  addSessionSystemUpdate,
  adoptConnectedMachineSessionBackgroundCommand,
  appendSessionEvents,
  appendSessionEventsForTurnAttempt,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  createTurnEndGoalContinuation,
  createTurnEndNextTurnProbe,
  getSessionSystemUpdateOutboxByDedupeKey,
  addSessionSystemUpdateWithSourceMutation,
  sessionSystemUpdateOutboxKindPayload,
  initializeSessionStartAtomically,
  insertWorkspaceCapture,
  listOutstandingSessionSystemUpdates,
  markSessionSystemUpdateOutboxDeliveredInTransaction,
  materializeGoalContinuation,
  mutateSessionControlInTransaction,
  peekSessionWork,
  releaseLeaseHolder,
  settleConnectedMachineSessionBackgroundCommand,
  settleSessionIdleWithParentOutbox,
  sessionWorkPeekStartsTurn,
  setSessionGoalStatusWithEvent,
  settleSessionInputWait,
  submitHumanPromptInTransaction,
  type Database,
  type TurnEndGoalContinuation,
  type TurnEndSettlingAttempt,
  waitForSessionInputWithEvent,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectSessionActivityRls,
} from "@opengeni/db";
import type { EventBus } from "@opengeni/events";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  createSandboxClientForBackend,
  normalizeRunCredentialsResolution,
  runCredentialRoot,
} from "@opengeni/runtime";
import { materializeRunCredentials } from "@opengeni/runtime/sandbox";
import { testSettings } from "@opengeni/testing/settings";
import { createTurnCredentialLeases } from "../src/activities/agent-turn/credential-leases";
import {
  finalizeTurnAttempt,
  type TurnFinalizationDeps,
} from "../src/activities/agent-turn/finalization";
import { createTurnContext } from "../src/activities/agent-turn/turn-context";
import {
  keepChildResultReportedOnce,
  reportChildResultAtTurnEnd,
} from "../src/activities/agent-turn/turn-end-child-result";
import { notifyParentOfChildIdle, type NotifyServices } from "../src/activities/parent-wake";
import { captureWhileIdle } from "../src/activities/workspace-capture";

setDefaultTimeout(120_000);
let fixture: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("capture-yield");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  fixture = acquired;
  app = createDb(fixture.appUrl, { searchPath: fixture.schema });
}, 180_000);

afterAll(async () => {
  await app?.close();
  await fixture?.release();
}, 60_000);

type ParentTurn = {
  accountId: string;
  workspaceId: string;
  subjectId: string;
  sessionId: string;
  turnId: string;
  executionGeneration: number;
  attemptId: string;
};

/** A session whose only turn is running: the turn whose end captures. */
async function runningTurn(options: { goal?: string; parent?: ParentTurn } = {}) {
  const suffix = crypto.randomUUID();
  const grant = options.parent
    ? {
        accountId: options.parent.accountId,
        workspaceId: options.parent.workspaceId,
        subjectId: options.parent.subjectId,
      }
    : (
        await bootstrapWorkspace(app.db, {
          accountExternalSource: "test",
          accountExternalId: `account-${suffix}`,
          accountName: "Capture yield",
          workspaceExternalSource: "test",
          workspaceExternalId: `workspace-${suffix}`,
          workspaceName: "Capture yield",
          subjectId: `subject-${suffix}`,
        })
      ).workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(app.db, {
    accountId: grant.accountId,
    workspaceId,
    ...(options.parent
      ? {
          parentSessionId: options.parent.sessionId,
          createdByActor: attemptActor(options.parent),
        }
      : {}),
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    initialMessage: "Start the child and report its result",
  });
  await initializeSessionStartAtomically(app.db, {
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
    ...(options.goal ? { goal: { text: options.goal, mutationPolicy: "preserve_intent" } } : {}),
  });
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(app.db, workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: `dispatch-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error(`turn was not claimed: ${claim.action}`);
  return {
    accountId: grant.accountId,
    workspaceId,
    subjectId: grant.subjectId,
    sessionId: session.id,
    sandboxGroupId: session.sandboxGroupId,
    turnId: claim.turn.id,
    triggerEventId: claim.turn.triggerEventId,
    executionGeneration: claim.turn.executionGeneration,
    attemptId,
  };
}
type Turn = Awaited<ReturnType<typeof runningTurn>>;

/** The session workflow starts the next turn for the pending input. */
async function claimNextTurn(previous: Turn): Promise<Turn> {
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(app.db, previous.workspaceId, {
    sessionId: previous.sessionId,
    workflowId: `session-${previous.sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: `dispatch-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error(`next turn was not claimed: ${claim.action}`);
  return {
    ...previous,
    turnId: claim.turn.id,
    triggerEventId: claim.turn.triggerEventId,
    executionGeneration: claim.turn.executionGeneration,
    attemptId,
  };
}

/** A turn waited, a child result woke it, and the turn that result started
 * has just ended: its wait is superseded but not yet cleared. */
async function turnAfterSupersededWait(options: { parent?: ParentTurn } = {}): Promise<Turn> {
  const first = await runningTurn(options);
  await waitForInput(first);
  await completeTurn(first);
  await addChildUpdate(first, "child_terminal_result");
  const second = await claimNextTurn(first);
  await completeTurn(second);
  expect(await peekSessionWork(app.db, second.workspaceId, second.sessionId)).toMatchObject({
    kind: "input-wait",
    disposition: "superseded",
    waitTurnId: first.turnId,
  });
  return second;
}

/** A child started a command, waited for it and was woken by its result, and the
 * turn that result started has just answered. The old wait is still stored. */
async function childWokenByCommand(options: { parent: ParentTurn; goal?: string }) {
  const first = await runningTurn(options);
  const finishCommand = await startBackgroundCommand(first);
  await waitForInput(first);
  await completeTurn(first);
  await finishCommand();
  const child = await claimNextTurn(first);
  await completeTurn(child);
  return { child, waitTurnId: first.turnId };
}

/** What the session workflow does after a turn, on this and earlier versions:
 * settle a stored wait its peek finds, then settle the child idle. */
async function workflowAfterTurn(child: Turn): Promise<void> {
  const peek = await peekSessionWork(app.db, child.workspaceId, child.sessionId);
  if (peek.kind === "input-wait") {
    await settleSessionInputWait(app.db, {
      accountId: child.accountId,
      workspaceId: child.workspaceId,
      sessionId: child.sessionId,
      waitTurnId: peek.waitTurnId,
      disposition: peek.disposition,
    });
  }
  await markChildIdle(child);
}

async function waitFinishedEvents(child: Turn) {
  return await fixture.admin<{ sequence: number; payload: Record<string, unknown> }[]>`
    select sequence, payload from session_events
    where session_id = ${child.sessionId} and type = 'session.wait.finished' order by sequence`;
}

/** Every result the parent was ever sent for this child, read or not. */
async function reportsEverSent(parent: Turn, child: Turn): Promise<number> {
  const [row] = await fixture.admin`select count(*)::int as n from session_system_updates
    where session_id = ${parent.sessionId} and source_id = ${child.sessionId}
      and kind = 'child_terminal_result'`;
  return row!.n;
}

/** A person pauses the chat, or resumes it. */
async function control(turn: Turn, action: "pause" | "resume"): Promise<void> {
  await withWorkspaceSessionActivityRls(app.db, turn.workspaceId, (db) =>
    db.transaction((tx) =>
      mutateSessionControlInTransaction(tx as unknown as typeof db, {
        accountId: turn.accountId,
        workspaceId: turn.workspaceId,
        sessionId: turn.sessionId,
        actor: { type: "human", subjectId: turn.subjectId },
        operationKey: crypto.randomUUID(),
        action,
      }),
    ),
  );
}

async function pauseAndResume(turn: Turn): Promise<void> {
  await control(turn, "pause");
  await control(turn, "resume");
}

async function setGoal(turn: Turn, status: "active" | "paused" | "completed"): Promise<void> {
  const type = ({ active: "resumed", paused: "paused", completed: "completed" } as const)[status];
  await setSessionGoalStatusWithEvent(app.db, turn.workspaceId, turn.sessionId, {
    status,
    event: { type: `goal.${type}`, actor: "api" } as Parameters<
      typeof setSessionGoalStatusWithEvent
    >[3]["event"],
  });
}

/** The child settled idle, but its notice has not been sent to the parent. */
async function settleUnsent(child: Turn): Promise<string> {
  const settled = await settleSessionIdleWithParentOutbox(
    app.db,
    child.workspaceId,
    child.sessionId,
  );
  if (settled.action !== "settled") throw new Error("child did not settle");
  return `child-completion:${child.sessionId}:${settled.episodeKey}`;
}

function attemptActor(turn: ParentTurn) {
  return {
    type: "agent_attempt" as const,
    attemptId: turn.attemptId,
    sessionId: turn.sessionId,
    turnId: turn.turnId,
    executionGeneration: turn.executionGeneration,
  };
}

/** The turn calls wait_for_input; its deadline is far away, so the wait holds. */
async function waitForInput(turn: Turn): Promise<void> {
  await waitForSessionInputWithEvent(app.db, turn.workspaceId, turn.sessionId, {
    reason: "Waiting for the worker",
    timeoutSeconds: 600,
    command: {
      accountId: turn.accountId,
      actor: attemptActor(turn),
      operationKey: crypto.randomUUID(),
    },
  });
}

/** The turn completes: the state the turn-end capture starts from. */
async function completeTurn(turn: Turn): Promise<void> {
  const settled = await applySessionTurnSettlement(app.db, turn.workspaceId, {
    sessionId: turn.sessionId,
    turnId: turn.turnId,
    triggerEventId: turn.triggerEventId,
    attemptId: turn.attemptId,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [{ type: "turn.completed", payload: { reason: "test" } }],
  });
  if (settled.action !== "settled") throw new Error(`turn did not settle: ${settled.action}`);
}

/** The turn ends asking a person a question (request_human_input). Returns
 * a function that answers it, as the person does. */
async function askPerson(
  turn: Turn,
  options: { expiresAt?: Date } = {},
): Promise<() => Promise<void>> {
  const requestId = crypto.randomUUID();
  const expiresAt = options.expiresAt ?? null;
  const questions = [
    {
      id: "environment",
      kind: "single_select" as const,
      prompt: "Which environment should I deploy to?",
      options: [
        { id: "staging", label: "Staging" },
        { id: "production", label: "Production" },
      ],
      required: true,
      allowOther: false,
    },
  ];
  const settled = await applySessionTurnSettlement(app.db, turn.workspaceId, {
    sessionId: turn.sessionId,
    turnId: turn.turnId,
    triggerEventId: turn.triggerEventId,
    attemptId: turn.attemptId,
    turnStatus: "requires_action",
    sessionStatus: "requires_action",
    activeTurnId: turn.turnId,
    runState: {
      serializedRunState: JSON.stringify({ version: 1, interrupted: true }),
      pendingApprovals: [],
      humanInputRequests: [
        { id: requestId, toolCallId: "human-call-1", questions, allowSkip: false, expiresAt },
      ],
    },
    events: [
      {
        type: "session.humanInput.requested",
        payload: {
          request: {
            id: requestId,
            questions,
            allowSkip: false,
            expiresAt: expiresAt?.toISOString() ?? null,
          },
        },
      },
      { type: "session.status.changed", payload: { status: "requires_action" } },
    ],
  });
  if (settled.action !== "settled") throw new Error(`turn did not settle: ${settled.action}`);
  return async () => {
    const answered = await acceptSessionHumanInputResponse(app.db, {
      accountId: turn.accountId,
      workspaceId: turn.workspaceId,
      sessionId: turn.sessionId,
      requestId,
      response: {
        outcome: "answered",
        answers: [{ questionId: "environment", values: ["staging"] }],
      },
      respondedBy: turn.subjectId,
      clientEventId: crypto.randomUUID(),
    });
    if (answered.action !== "accepted") throw new Error(`answer not accepted: ${answered.action}`);
  };
}

/** A process the turn started (an interactive exec, not an adopted background
 * command) is still open: its attempt's quiescence receipt waits for it, as
 * it does until finalization closes the turn's tools after the capture. */
async function leaveProcessOpen(turn: Turn): Promise<void> {
  const leaseId = crypto.randomUUID();
  const admissionId = crypto.randomUUID();
  const processId = crypto.randomUUID();
  await fixture.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`insert into sandbox_leases ${tx({
      id: leaseId,
      account_id: turn.accountId,
      workspace_id: turn.workspaceId,
      sandbox_group_id: turn.sandboxGroupId,
      backend: "modal",
      expires_at: new Date(Date.now() + 60_000),
    })}`;
    const base = {
      account_id: turn.accountId,
      workspace_id: turn.workspaceId,
      session_id: turn.sessionId,
      lease_id: leaseId,
      sandbox_group_id: turn.sandboxGroupId,
      lease_epoch: 0,
      provider_backend: "modal",
      provider_instance_id: "sb-test",
      route_kind: "home",
      route_epoch: 0,
    };
    await tx`insert into sandbox_workspace_mutation_admissions ${tx({
      ...base,
      id: admissionId,
      actor_kind: "turn",
      actor_id: turn.attemptId,
      turn_id: turn.turnId,
      attempt_id: turn.attemptId,
      execution_generation: turn.executionGeneration,
      holder_kind: "turn",
      holder_id: `turn:${turn.attemptId}`,
      workspace_generation: 1,
      operation: "execCommand",
      provider_outcome: "resolved",
      settled_at: new Date(),
    })}`;
    await tx`insert into sandbox_retained_processes ${tx({
      ...base,
      id: processId,
      parent_admission_id: admissionId,
      holder_id: `process:${processId}`,
      owner_actor_kind: "turn",
      owner_actor_id: turn.attemptId,
      owner_attempt_id: turn.attemptId,
      owner_turn_id: turn.turnId,
      owner_execution_generation: turn.executionGeneration,
      provider_session_id: 1,
      state: "active",
    })}`;
  });
}

async function updateSession(turn: Turn, change: Record<string, unknown>): Promise<void> {
  await fixture.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set ${tx(change)}
      where workspace_id = ${turn.workspaceId} and id = ${turn.sessionId}`;
  });
}

async function setQuestionDeadline(turn: Turn, expiresAt: Date): Promise<void> {
  await fixture.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update session_human_input_requests set expires_at = ${expiresAt}
      where workspace_id = ${turn.workspaceId} and session_id = ${turn.sessionId}
        and status = 'pending'`;
  });
}

/** A background command the turn started; returns a function that finishes it. */
async function startBackgroundCommand(turn: Turn): Promise<() => Promise<void>> {
  const command = {
    accountId: turn.accountId,
    workspaceId: turn.workspaceId,
    sessionId: turn.sessionId,
    commandId: crypto.randomUUID(),
    controlWorkspaceId: turn.workspaceId,
    enrollmentId: crypto.randomUUID(),
    connectionInstanceId: crypto.randomUUID(),
    opId: crypto.randomUUID(),
  };
  await adoptConnectedMachineSessionBackgroundCommand(app.db, {
    ...command,
    turnId: turn.turnId,
    attemptId: turn.attemptId,
    executionGeneration: turn.executionGeneration,
    command: "make test",
  });
  return async () => {
    await settleConnectedMachineSessionBackgroundCommand(app.db, {
      ...command,
      outcome: "exited",
      exitCode: 0,
      reason: "op_exit",
    });
  };
}

async function queueMessage(turn: Turn, delivery: "send" | "steer" = "send"): Promise<void> {
  await withWorkspaceSubjectSessionActivityRls(app.db, turn.workspaceId, turn.subjectId, (db) =>
    db.transaction((tx) =>
      submitHumanPromptInTransaction(tx as unknown as typeof db, {
        accountId: turn.accountId,
        workspaceId: turn.workspaceId,
        sessionId: turn.sessionId,
        subjectId: turn.subjectId,
        actor: { type: "human", subjectId: turn.subjectId },
        operationKey: `${delivery}-${crypto.randomUUID()}`,
        delivery,
        text: "One more thing",
        resources: [],
        reasoningEffortFallback: "low",
        source: "user",
      }),
    ),
  );
}

async function addChildUpdate(
  turn: Turn,
  kind: "child_terminal_result" | "child_progress",
): Promise<void> {
  const childSessionId = crypto.randomUUID();
  const result = await addSessionSystemUpdate(app.db, {
    accountId: turn.accountId,
    workspaceId: turn.workspaceId,
    sessionId: turn.sessionId,
    sourceId: childSessionId,
    dedupeKey: `${kind}:${childSessionId}`,
    ...(kind === "child_terminal_result"
      ? {
          kind,
          classification: "success" as const,
          summary: "Child completed",
          payload: { type: kind, childSessionId, status: "idle" as const },
        }
      : {
          kind,
          classification: "info" as const,
          summary: "Child progress",
          payload: {
            type: kind,
            childSessionId,
            goalId: crypto.randomUUID(),
            objectiveRevision: 1,
            operationId: crypto.randomUUID(),
            progressNote: "Halfway",
          },
        }),
  } as Parameters<typeof addSessionSystemUpdate>[1]);
  if (!result.added) throw new Error(`system update was not added: ${result.reason}`);
}

/** Runs the turn-end capture as finalization does, with a stub that blocks
 * until it is told to stop or `blockMs` passes. */
async function captureAtTurnEnd(
  turn: Turn,
  blockMs: number,
  onStart?: () => void,
  probe: { writers?: TurnEndSettlingAttempt["writers"]; goal?: TurnEndGoalContinuation } = {},
) {
  const startedAt = performance.now();
  let yielded = false;
  await captureWhileIdle({
    hasPendingWork: createTurnEndNextTurnProbe(
      app.db,
      turn.workspaceId,
      turn.sessionId,
      { turnId: turn.turnId, attemptId: turn.attemptId },
      probe,
    ),
    capture: (signal) =>
      new Promise<void>((resolve) => {
        onStart?.();
        const onAbort = () => {
          yielded = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, blockMs);
        signal.addEventListener("abort", onAbort, { once: true });
      }),
  });
  return { elapsedMs: performance.now() - startedAt, yielded };
}

/** Starts the capture, lets it run, then commits `arrive`; resolves with how
 * long the capture went on after the input was committed. */
async function arriveDuringCapture(turn: Turn, arrive: () => Promise<void>) {
  const capture = captureAtTurnEnd(turn, 20_000);
  await Bun.sleep(300);
  await arrive();
  const arrivedAt = performance.now();
  const { yielded } = await capture;
  return { yielded, afterArrivalMs: performance.now() - arrivedAt };
}

/** Starts the capture while the deadline is still distant, then sets it
 * `leadMs` ahead once the capture runs, so setup time cannot move it;
 * resolves with when the capture yielded relative to that deadline. */
async function deadlineDuringCapture(
  turn: Turn,
  setDeadline: (at: Date) => Promise<void>,
  leadMs: number,
) {
  let started!: () => void;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const capture = captureAtTurnEnd(turn, 20_000, started);
  // A capture skipped at its first check ends without starting: fail at once.
  const ranFirst = await Promise.race([running.then(() => true), capture.then(() => false)]);
  expect(ranFirst).toBe(true);
  const deadline = new Date(Date.now() + leadMs);
  await setDeadline(deadline);
  const { yielded } = await capture;
  return { yielded, afterDeadlineMs: Date.now() - deadline.getTime() };
}

/** Settling the turn armed its active goal's next continuation. */
async function armGoal(turn: Turn): Promise<void> {
  await fixture.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update session_goals
      set continuation_wake_revision = continuation_observed_revision + 1
      where workspace_id = ${turn.workspaceId} and session_id = ${turn.sessionId}`;
  });
}

/** Counts full session peeks (each starts with one read of pending
 * interruptions in request order). */
async function countingPeeks<T>(run: () => Promise<T>): Promise<{ result: T; peeks: number }> {
  const driver = (app.db as unknown as { $client: postgres.Sql }).$client;
  let peeks = 0;
  driver.options.debug = (_connection, query) => {
    if (query.includes("session_attempt_interruptions") && query.includes("requested_at")) {
      peeks += 1;
    }
  };
  try {
    return { result: await run(), peeks };
  } finally {
    driver.options.debug = false;
  }
}

/** Events the session records while the capture runs (here, every 50ms). */
async function appendEventsDuring<T>(turn: Turn, run: Promise<T>): Promise<T> {
  const stop = new AbortController();
  const appending = (async () => {
    while (!stop.signal.aborted) {
      await appendSessionEvents(app.db, turn.workspaceId, turn.sessionId, [
        { type: "sandbox.box.snapshot", payload: { trigger: "turn-end" } },
      ]);
      await Bun.sleep(50);
    }
  })();
  try {
    return await run;
  } finally {
    stop.abort();
    await appending;
  }
}

/** A workspace write of the turn whose provider outcome is unknown: nothing
 * in finalization settles it, so the next turn waits for its recovery. */
async function leaveUnknownWrite(turn: Turn, holderId = `turn:${turn.attemptId}`): Promise<void> {
  const leaseId = crypto.randomUUID();
  await fixture.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`insert into sandbox_leases ${tx({
      id: leaseId,
      account_id: turn.accountId,
      workspace_id: turn.workspaceId,
      sandbox_group_id: turn.sandboxGroupId,
      backend: "modal",
      expires_at: new Date(Date.now() + 60_000),
    })}`;
    await tx`insert into sandbox_workspace_mutation_admissions ${tx({
      id: crypto.randomUUID(),
      account_id: turn.accountId,
      workspace_id: turn.workspaceId,
      session_id: turn.sessionId,
      lease_id: leaseId,
      sandbox_group_id: turn.sandboxGroupId,
      lease_epoch: 0,
      provider_backend: "modal",
      provider_instance_id: "sb-test",
      route_kind: "home",
      route_epoch: 0,
      actor_kind: "turn",
      actor_id: turn.attemptId,
      turn_id: turn.turnId,
      attempt_id: turn.attemptId,
      execution_generation: turn.executionGeneration,
      holder_kind: "turn",
      holder_id: holderId,
      workspace_generation: 1,
      operation: "execCommand",
      orphaned_at: new Date(),
    })}`;
  });
}

/** Failures the services report; without `failures` a reported one fails the test. */
function notifyServices(failures?: string[]): NotifyServices {
  return {
    db: app.db,
    bus: { publish: async () => undefined } as unknown as EventBus,
    settings: testSettings(),
    observability: {
      info: () => undefined,
      error: (message: string, detail: unknown) => {
        if (!failures) throw new Error(`notify failed: ${JSON.stringify(detail)}`);
        failures.push(message);
      },
    } as unknown as NotifyServices["observability"],
    wakeSessionWorkflow: null,
  };
}

/** What the workflow's markSessionIdle does once the child's activity returns. */
async function markChildIdle(child: Turn): Promise<void> {
  const settled = await settleSessionIdleWithParentOutbox(
    app.db,
    child.workspaceId,
    child.sessionId,
  );
  if (settled.action !== "settled" || !settled.notifyParent) return;
  await notifyParentOfChildIdle(
    notifyServices(),
    child.workspaceId,
    child.sessionId,
    settled.episodeKey,
  );
}

/** Runs the production finalizer of a turn that ended idle, on a sandbox that
 * stops answering while `held` waits on it: that wait ends with `answer`.
 * `reached` resolves once the finalizer waits there. With a `box`, the held
 * cleanup then runs its real command in it. */
function finalizeOnSilentSandbox(
  turn: Turn,
  held: "credential renewal" | "credential cleanup",
  box: object = {
    // Answers as a sandbox that ran the command.
    exec: async () => ({
      stdout: "__OPENGENI_RUN_CREDENTIAL_COMMAND_OK__",
      stderr: "",
      exitCode: 0,
    }),
  },
) {
  let answer!: () => void;
  let reach!: () => void;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  const waitForSandbox = async () => {
    reach();
    await answered;
  };
  const settings = { ...testSettings(), workspaceCaptureEnabled: false };
  const context = createTurnContext({ settings, cancellationRequestedAt: null });
  context.control.activityStatus = "idle";
  context.control.turnMetricOutcome = "completed";
  context.attempt.turnId = turn.turnId;
  context.attempt.executionGeneration = turn.executionGeneration;
  if (held === "credential renewal") {
    context.renewals.runCredentialRenewal = {
      stop: waitForSandbox,
    } as unknown as typeof context.renewals.runCredentialRenewal;
  } else {
    context.renewals.runCredentialSession = box;
  }
  const services = notifyServices();
  const observability = {
    ...services.observability,
    incrementCounter: () => undefined,
    incrementGauge: () => undefined,
    setGauge: () => undefined,
    observeHistogram: () => undefined,
    warn: () => undefined,
    recordWorkerActivity: () => undefined,
  } as unknown as TurnFinalizationDeps["observability"];
  const finished = finalizeTurnAttempt({
    ...context,
    ...services,
    observability,
    settings,
    input: {
      accountId: turn.accountId,
      workspaceId: turn.workspaceId,
      sessionId: turn.sessionId,
      attemptId: turn.attemptId,
    },
    activityStarted: performance.now(),
    activitySpan: { end: () => undefined },
    sandboxResumeController: new AbortController(),
    cancellationSignal: new AbortController().signal,
    activityContext: { heartbeat: () => undefined },
    requestWorkerDrain: () => undefined,
    leases: createTurnCredentialLeases({
      db: app.db,
      observability,
      accountId: turn.accountId,
      workspaceId: turn.workspaceId,
      codexWorkspaceKey: turn.workspaceId,
      getTurnId: () => turn.turnId,
    }),
    // Recorded once the sandbox answers, after an early report.
    machineOpObserver: {
      drainEvents: () => [
        {
          type: "machine.op.recovered",
          payload: { op: "exec", faultClass: "unknown", attempts: 2 },
        },
      ],
    },
    stopLeaseHeartbeat: () => undefined,
    turnCompletionMemoryCollector: { schedule: () => undefined },
    noteCancellationRequested: () => undefined,
    requireResolvedSandboxForMutation: () => ({}),
    runWorkspaceMutationForSandbox: async (
      _sandbox: unknown,
      _operation: string,
      write: () => Promise<unknown>,
    ) => {
      await waitForSandbox();
      return await write();
    },
  } as unknown as TurnFinalizationDeps);
  return { answer, reached, finished };
}

type LocalBox = {
  exec: (args: { cmd: string }) => Promise<{ stdout: string }>;
  close: () => Promise<void>;
};

/** Runs `use` on a real box of the local backend. */
async function withLocalBox(use: (box: LocalBox) => Promise<void>): Promise<void> {
  const client = createSandboxClientForBackend(
    "local",
    testSettings({ sandboxBackend: "local" }),
  ) as unknown as { create: (manifest: object) => Promise<LocalBox> };
  const box = await client.create({});
  try {
    await use(box);
  } finally {
    await box.close();
  }
}

/** Writes a turn's run credentials as its setup does: the first write of an
 * attempt removes every earlier attempt's. */
async function writeCredentials(box: LocalBox, turn: Turn, token: string): Promise<void> {
  const owner = {
    accountId: turn.accountId,
    workspaceId: turn.workspaceId,
    sessionId: turn.sessionId,
  };
  await materializeRunCredentials(
    box as never,
    normalizeRunCredentialsResolution(
      {
        status: "ok",
        ...owner,
        environment: { TOKEN: token },
        files: [{ path: "cloud/token", content: token, mode: "0400" }],
        fileEnvironment: {},
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      owner,
    ),
    {
      sessionId: turn.sessionId,
      attemptId: turn.attemptId,
      executionGeneration: turn.executionGeneration,
      pruneOtherAttempts: true,
    },
  );
}

/** The tokens in the files of every run credential version a chat has. */
async function credentialTokens(box: LocalBox, turn: Turn): Promise<string[]> {
  const { stdout } = await box.exec({
    cmd: `find ${runCredentialRoot(turn.sessionId)}/versions -path '*/files/cloud/token' -exec sh -c 'cat "$1"; echo' _ {} \\; 2>/dev/null || :`,
  });
  return stdout.split("\n").filter(Boolean).sort();
}

/** The version its next commands read, or an empty string. */
async function activeToken(box: LocalBox, turn: Turn): Promise<string> {
  const root = runCredentialRoot(turn.sessionId);
  const { stdout } = await box.exec({
    cmd: `cat "${root}/versions/$(cat ${root}/current 2>/dev/null)/files/cloud/token" 2>/dev/null || :`,
  });
  return stdout.trim();
}

async function childResultsFor(parent: Turn, child: Turn): Promise<number> {
  const updates = await listOutstandingSessionSystemUpdates(
    app.db,
    parent.workspaceId,
    parent.sessionId,
  );
  return updates.filter(
    (update) => update.kind === "child_terminal_result" && update.sourceId === child.sessionId,
  ).length;
}

describe("the turn-end capture yields when the next turn would start", () => {
  test("a child result that arrives during the capture stops it within a second", async () => {
    const turn = await runningTurn();
    await completeTurn(turn);
    const result = await arriveDuringCapture(turn, () =>
      addChildUpdate(turn, "child_terminal_result"),
    );
    expect(result.yielded).toBe(true);
    expect(result.afterArrivalMs).toBeLessThan(1_000);
  });

  test("a compaction request alone does not skip the turn-end snapshot", async () => {
    const turn = await runningTurn();
    await completeTurn(turn);
    await updateSession(turn, { compact_requested: true });
    const snapshotProbe = () =>
      createTurnEndNextTurnProbe(
        app.db,
        turn.workspaceId,
        turn.sessionId,
        { turnId: turn.turnId, attemptId: turn.attemptId },
        { writers: "strict", compaction: false },
      )();
    // The compaction turn never takes the box, so the snapshot still runs.
    expect(await snapshotProbe()).toBe(false);
    // A queued message behind it does start a turn that takes the box.
    await queueMessage(turn);
    expect(await snapshotProbe()).toBe(true);
  });

  test("a child result that arrived during the turn skips the capture", async () => {
    const turn = await runningTurn();
    await addChildUpdate(turn, "child_terminal_result");
    await completeTurn(turn);
    const { elapsedMs } = await captureAtTurnEnd(turn, 20_000);
    expect(elapsedMs).toBeLessThan(1_000);
  });

  test("a command result for the turn's held wait stops the capture", async () => {
    const turn = await runningTurn();
    const finishCommand = await startBackgroundCommand(turn);
    await waitForInput(turn);
    await completeTurn(turn);
    const result = await arriveDuringCapture(turn, finishCommand);
    expect(result.yielded).toBe(true);
    expect(result.afterArrivalMs).toBeLessThan(1_000);
  });

  test("a deferred child notice with no wait stops the capture", async () => {
    const turn = await runningTurn();
    await completeTurn(turn);
    const result = await arriveDuringCapture(turn, () => addChildUpdate(turn, "child_progress"));
    expect(result.yielded).toBe(true);
    expect(result.afterArrivalMs).toBeLessThan(1_000);
  });

  test("a deferred child notice for a held wait does not stop the capture", async () => {
    const turn = await runningTurn();
    await waitForInput(turn);
    await completeTurn(turn);
    await addChildUpdate(turn, "child_progress");
    const { elapsedMs, yielded } = await captureAtTurnEnd(turn, 1_500);
    expect(yielded).toBe(false);
    expect(elapsedMs).toBeGreaterThanOrEqual(1_400);
  });

  test("a child result while the turn waits on a person does not stop the capture", async () => {
    const turn = await runningTurn();
    await askPerson(turn);
    await addChildUpdate(turn, "child_terminal_result");
    const { elapsedMs, yielded } = await captureAtTurnEnd(turn, 1_500);
    expect(yielded).toBe(false);
    expect(elapsedMs).toBeGreaterThanOrEqual(1_400);
  });

  test("a queued message stops the capture", async () => {
    const turn = await runningTurn();
    await completeTurn(turn);
    const result = await arriveDuringCapture(turn, () => queueMessage(turn));
    expect(result.yielded).toBe(true);
    expect(result.afterArrivalMs).toBeLessThan(1_000);
  });

  test("a queued message stops the capture while the turn's own process is still open", async () => {
    const turn = await runningTurn();
    await completeTurn(turn);
    await leaveProcessOpen(turn);
    const result = await arriveDuringCapture(turn, () => queueMessage(turn));
    expect(result.yielded).toBe(true);
    expect(result.afterArrivalMs).toBeLessThan(1_000);
    // Without the settling attempt, the peek waits for that attempt's receipt.
    expect(await peekSessionWork(app.db, turn.workspaceId, turn.sessionId)).toEqual({
      kind: "cancellation-wait",
      attemptId: turn.attemptId,
    });
  });

  test("an answer to the turn's own question stops the capture", async () => {
    const turn = await runningTurn();
    const answer = await askPerson(turn);
    const result = await arriveDuringCapture(turn, answer);
    expect(result.yielded).toBe(true);
    expect(result.afterArrivalMs).toBeLessThan(1_000);
  });

  test("a question whose deadline passes during the capture stops it", async () => {
    const turn = await runningTurn();
    await askPerson(turn, { expiresAt: new Date(Date.now() + 60_000) });
    // The deadline lands after the probe's 2s re-peek, so the remembered
    // approval wait must be judged against the clock.
    const result = await deadlineDuringCapture(turn, (at) => setQuestionDeadline(turn, at), 2_700);
    expect(result.yielded).toBe(true);
    expect(result.afterDeadlineMs).toBeGreaterThanOrEqual(-50);
    expect(result.afterDeadlineMs).toBeLessThan(1_000);
  });

  test("a question whose deadline is still ahead does not stop the capture", async () => {
    const turn = await runningTurn();
    await askPerson(turn, { expiresAt: new Date(Date.now() + 60_000) });
    const { elapsedMs, yielded } = await captureAtTurnEnd(turn, 1_500);
    expect(yielded).toBe(false);
    expect(elapsedMs).toBeGreaterThanOrEqual(1_400);
  });

  test("a wait whose deadline passes during the capture stops it", async () => {
    const turn = await runningTurn();
    await waitForInput(turn);
    await completeTurn(turn);
    const result = await deadlineDuringCapture(
      turn,
      (at) => updateSession(turn, { input_wait_until: at }),
      1_000,
    );
    expect(result.yielded).toBe(true);
    expect(result.afterDeadlineMs).toBeGreaterThanOrEqual(-50);
    expect(result.afterDeadlineMs).toBeLessThan(1_000);
  });

  test("a compaction request stops the capture", async () => {
    const turn = await runningTurn();
    await completeTurn(turn);
    const result = await arriveDuringCapture(turn, () =>
      updateSession(turn, { compact_requested: true }),
    );
    expect(result.yielded).toBe(true);
    expect(result.afterArrivalMs).toBeLessThan(1_000);
  });

  test("a deferred notice behind a superseded wait stops the capture", async () => {
    const turn = await turnAfterSupersededWait();
    const result = await arriveDuringCapture(turn, () => addChildUpdate(turn, "child_progress"));
    expect(result.yielded).toBe(true);
    expect(result.afterArrivalMs).toBeLessThan(1_000);
  });

  test("a superseded wait alone does not stop the capture, even past its deadline", async () => {
    const turn = await turnAfterSupersededWait();
    await updateSession(turn, { input_wait_until: new Date(Date.now() - 1_000) });
    const {
      result: { elapsedMs, yielded },
      peeks,
    } = await countingPeeks(() => captureAtTurnEnd(turn, 2_500));
    expect(yielded).toBe(false);
    expect(elapsedMs).toBeGreaterThanOrEqual(2_400);
    // Its passed deadline is not a timeout, so it never opens the full peek.
    expect(peeks).toBe(0);
  });

  test("with nothing waiting the capture runs to its end on one cheap read per poll", async () => {
    const turn = await runningTurn();
    await completeTurn(turn);
    const driver = (app.db as unknown as { $client: postgres.Sql }).$client;
    const queries: string[] = [];
    driver.options.debug = (_connection, query) => {
      queries.push(query);
    };
    try {
      const { elapsedMs, yielded } = await captureAtTurnEnd(turn, 1_500);
      expect(yielded).toBe(false);
      expect(elapsedMs).toBeGreaterThanOrEqual(1_400);
    } finally {
      driver.options.debug = false;
    }
    const reads = queries.filter((query) => /session_system_updates|session_turns/u.test(query));
    expect(reads.length).toBeGreaterThan(0);
    // The full peek (here, its interruption and session reads) never runs.
    expect(queries.some((query) => query.includes("session_attempt_interruptions"))).toBe(false);
    expect(reads.every((query) => query.includes("session_system_updates"))).toBe(true);
  });
});

describe("the turn-end work does not hold back the next turn", () => {
  test("an armed goal continuation stops the capture once the goal step continues it", async () => {
    const turn = await runningTurn({ goal: "Ship the release" });
    await completeTurn(turn);
    await armGoal(turn);
    let steps = 0;
    const goal = createTurnEndGoalContinuation(async () => {
      steps += 1;
      // The step materializes the continuation the next turn delivers.
      await queueMessage(turn);
      return { action: "continue" };
    });
    // It gives way at its first check: the capture does not start.
    const { elapsedMs } = await captureAtTurnEnd(turn, 20_000, undefined, { goal });
    expect(elapsedMs).toBeLessThan(1_000);
    expect(steps).toBe(1);
  });

  test("a paced goal continuation keeps the capture, without re-running its step or peeking", async () => {
    const turn = await runningTurn({ goal: "Ship the release" });
    await completeTurn(turn);
    await armGoal(turn);
    let steps = 0;
    const goal = createTurnEndGoalContinuation(async () => {
      steps += 1;
      return { action: "deferred", notBefore: new Date(Date.now() + 60_000) };
    });
    const {
      result: { elapsedMs, yielded },
      peeks,
    } = await countingPeeks(() => captureAtTurnEnd(turn, 2_500, undefined, { goal }));
    expect(yielded).toBe(false);
    expect(elapsedMs).toBeGreaterThanOrEqual(2_400);
    expect(steps).toBe(1);
    expect(peeks).toBe(1);
  });

  test("a goal step that decides nothing, or fails, is not run again", async () => {
    for (const outcome of ["none", "error"] as const) {
      const turn = await runningTurn({ goal: "Ship the release" });
      await completeTurn(turn);
      await armGoal(turn);
      let steps = 0;
      const errors: unknown[] = [];
      const goal = createTurnEndGoalContinuation(
        async () => {
          steps += 1;
          if (outcome === "error") throw new Error("goal admission unavailable");
          return { action: "none" };
        },
        (error) => errors.push(error),
      );
      const { yielded } = await captureAtTurnEnd(turn, 2_500, undefined, { goal });
      expect(yielded).toBe(false);
      expect(steps).toBe(1);
      expect(errors).toHaveLength(outcome === "error" ? 1 : 0);
    }
  });

  test("new events re-peek at most twice a second while the turn waits on a person", async () => {
    const turn = await runningTurn();
    await askPerson(turn);
    const {
      result: { yielded },
      peeks,
    } = await countingPeeks(() => appendEventsDuring(turn, captureAtTurnEnd(turn, 2_000)));
    expect(yielded).toBe(false);
    // One peek at the start, then one per 500ms at most: not one per event.
    expect(peeks).toBeLessThanOrEqual(5);
  });

  test("events do not re-peek while no turn is open", async () => {
    const turn = await runningTurn();
    await waitForInput(turn);
    await completeTurn(turn);
    await addChildUpdate(turn, "child_progress");
    const {
      result: { yielded },
      peeks,
    } = await countingPeeks(() => appendEventsDuring(turn, captureAtTurnEnd(turn, 1_500)));
    expect(yielded).toBe(false);
    expect(peeks).toBe(1);
  });

  test("a write of the turn's own attempt that nothing settles keeps the capture", async () => {
    const turn = await runningTurn();
    await completeTurn(turn);
    await leaveUnknownWrite(turn);
    await queueMessage(turn);
    // The session workflow waits for that write's recovery before the next
    // turn, so the capture has no reason to give way.
    expect(
      await peekSessionWork(app.db, turn.workspaceId, turn.sessionId, false, undefined, {
        attemptId: turn.attemptId,
        writers: "settling",
      }),
    ).toEqual({ kind: "cancellation-wait", attemptId: turn.attemptId });
    const { yielded, elapsedMs } = await captureAtTurnEnd(turn, 1_500);
    expect(yielded).toBe(false);
    expect(elapsedMs).toBeGreaterThanOrEqual(1_400);
  });

  test("a write of the turn's own that its release settles does not hold the next turn", async () => {
    const turn = await runningTurn();
    await completeTurn(turn);
    await leaveUnknownWrite(turn, `turn-attempt:${turn.attemptId}`);
    await queueMessage(turn);
    const probe = (writers: TurnEndSettlingAttempt["writers"], ownTurnWritesSettleIn?: string) =>
      createTurnEndNextTurnProbe(
        app.db,
        turn.workspaceId,
        turn.sessionId,
        { turnId: turn.turnId, attemptId: turn.attemptId },
        { writers, ...(ownTurnWritesSettleIn ? { ownTurnWritesSettleIn } : {}) },
      )();
    // Without the drain's proof the write holds, before and after the close.
    expect(await probe("settling")).toBe(false);
    expect(await probe("strict")).toBe(false);
    expect(await probe("strict", crypto.randomUUID())).toBe(false);
    // With it, the release settles that write, so the next turn starts.
    expect(await probe("settling", turn.sandboxGroupId)).toBe(true);
    expect(await probe("strict", turn.sandboxGroupId)).toBe(true);
    await releaseLeaseHolder(app.db, {
      accountId: turn.accountId,
      workspaceId: turn.workspaceId,
      sandboxGroupId: turn.sandboxGroupId,
      kind: "turn",
      holderId: `turn-attempt:${turn.attemptId}`,
      idleGraceMs: 0,
      workspaceWritersQuiesced: true,
    });
    expect(
      sessionWorkPeekStartsTurn(await peekSessionWork(app.db, turn.workspaceId, turn.sessionId)),
    ).toBe(true);
  });

  test("after the tools close, a process that outlived them holds the strict gate", async () => {
    const turn = await runningTurn();
    await completeTurn(turn);
    await leaveProcessOpen(turn);
    await queueMessage(turn);
    const probe = (writers: TurnEndSettlingAttempt["writers"]) =>
      createTurnEndNextTurnProbe(
        app.db,
        turn.workspaceId,
        turn.sessionId,
        { turnId: turn.turnId, attemptId: turn.attemptId },
        { writers },
      )();
    // Before the close the capture gives way (the close ends the process);
    // after it, the recapture does not give way to a turn that still waits.
    expect(await probe("settling")).toBe(true);
    expect(await probe("strict")).toBe(false);
    const { yielded } = await captureAtTurnEnd(turn, 1_500, undefined, { writers: "strict" });
    expect(yielded).toBe(false);
  });

  test("a finished child reports its result before its turn-end work, and only once", async () => {
    const parent = await runningTurn();
    const child = await runningTurn({ parent });
    await completeTurn(child);
    const episodeKey = await reportChildResultAtTurnEnd(notifyServices(), {
      workspaceId: child.workspaceId,
      sessionId: child.sessionId,
      attemptId: child.attemptId,
    });
    expect(episodeKey).not.toBeNull();
    expect(await childResultsFor(parent, child)).toBe(1);
    // The capture then records its revision, and finalization keeps the
    // result to one report before the workflow settles the child idle.
    await appendSessionEvents(app.db, child.workspaceId, child.sessionId, [
      { type: "sandbox.box.snapshot", payload: { trigger: "turn-end" } },
    ]);
    await keepChildResultReportedOnce(
      { db: app.db },
      { workspaceId: child.workspaceId, sessionId: child.sessionId, episodeKey: episodeKey! },
    );
    await markChildIdle(child);
    expect(await childResultsFor(parent, child)).toBe(1);
  });

  test.each(["credential renewal", "credential cleanup"] as const)(
    "a %s waiting on a silent sandbox does not hold a finished child's result",
    async (held) => {
      const parent = await runningTurn();
      const child = await runningTurn({ parent });
      await completeTurn(child);
      const finalizer = finalizeOnSilentSandbox(child, held);
      await finalizer.reached;
      try {
        expect(await childResultsFor(parent, child)).toBe(1);
      } finally {
        finalizer.answer();
        await finalizer.finished;
      }
      await markChildIdle(child);
      expect(await childResultsFor(parent, child)).toBe(1);
    },
  );

  test.each(["credential renewal", "credential cleanup"] as const)(
    "a %s waiting on a silent sandbox does not hold the result of a child its command woke",
    async (held) => {
      const parent = await runningTurn();
      const { child, waitTurnId } = await childWokenByCommand({ parent });
      const finalizer = finalizeOnSilentSandbox(child, held);
      await finalizer.reached;
      try {
        expect(await childResultsFor(parent, child)).toBe(1);
      } finally {
        finalizer.answer();
        await finalizer.finished;
      }
      await workflowAfterTurn(child);
      await workflowAfterTurn(child);
      expect(await reportsEverSent(parent, child)).toBe(1);
      expect(await waitFinishedEvents(child)).toMatchObject([
        { payload: { waitTurnId, outcome: "input", reason: "Waiting for the worker" } },
      ]);
    },
  );

  test("a cleanup that runs after the report removes only its own attempt's credentials", async () => {
    await withLocalBox(async (box) => {
      const parent = await runningTurn();
      const child = await runningTurn({ parent });
      await completeTurn(child);
      await writeCredentials(box, child, "child-first");
      const finalizer = finalizeOnSilentSandbox(child, "credential cleanup", box);
      await finalizer.reached;
      let next: Turn;
      try {
        expect(await childResultsFor(parent, child)).toBe(1);
        // The parent acts on the report while that cleanup still waits: it
        // works in the same sandbox, and messages the child again.
        await writeCredentials(box, parent, "parent");
        await queueMessage(child);
        next = await claimNextTurn(child);
        await writeCredentials(box, next, "child-next");
      } finally {
        finalizer.answer();
        await finalizer.finished;
      }
      expect(await credentialTokens(box, next)).toEqual(["child-next"]);
      expect(await activeToken(box, next)).toBe("child-next");
      expect(await activeToken(box, parent)).toBe("parent");
    });
  });

  test("a cleanup after the report still removes its attempt's credentials", async () => {
    await withLocalBox(async (box) => {
      const parent = await runningTurn();
      const child = await runningTurn({ parent });
      await completeTurn(child);
      await writeCredentials(box, child, "child-first");
      const finalizer = finalizeOnSilentSandbox(child, "credential cleanup", box);
      await finalizer.reached;
      expect(await childResultsFor(parent, child)).toBe(1);
      expect(await credentialTokens(box, child)).toEqual(["child-first"]);
      finalizer.answer();
      await finalizer.finished;
      expect(await credentialTokens(box, child)).toEqual([]);
      expect(await activeToken(box, child)).toBe("");
    });
  });

  test("a worker lost between the report and the cleanup leaves the credentials to the next turn", async () => {
    await withLocalBox(async (box) => {
      const parent = await runningTurn();
      const child = await runningTurn({ parent });
      await completeTurn(child);
      await writeCredentials(box, child, "child-first");
      // Never answered while the test looks: this worker is gone.
      const lost = finalizeOnSilentSandbox(child, "credential cleanup", box);
      await lost.reached;
      try {
        expect(await childResultsFor(parent, child)).toBe(1);
        await markChildIdle(child);
        expect(await childResultsFor(parent, child)).toBe(1);
        // Nothing else removes them while the child is idle, whether the
        // report went out before the cleanup or after it.
        expect(await credentialTokens(box, child)).toEqual(["child-first"]);
        await queueMessage(child);
        const next = await claimNextTurn(child);
        await writeCredentials(box, next, "child-next");
        expect(await credentialTokens(box, next)).toEqual(["child-next"]);
      } finally {
        lost.answer();
        await lost.finished;
      }
    });
  });

  test.each([false, true])(
    "a finalizer that runs again after a lost worker does not report again (parent read it: %p)",
    async (consumed) => {
      const parent = await runningTurn();
      const child = await runningTurn({ parent });
      if (consumed) {
        await waitForInput(parent);
        await completeTurn(parent);
      }
      await completeTurn(child);
      const lost = finalizeOnSilentSandbox(child, "credential cleanup");
      await lost.reached;
      try {
        expect(await childResultsFor(parent, child)).toBe(1);
        if (consumed) await completeTurn(await claimNextTurn(parent));
        const outstanding = consumed ? 0 : 1;
        expect(await childResultsFor(parent, child)).toBe(outstanding);
        const again = finalizeOnSilentSandbox(child, "credential cleanup");
        await again.reached;
        expect(await childResultsFor(parent, child)).toBe(outstanding);
        again.answer();
        await again.finished;
        await markChildIdle(child);
        expect(await childResultsFor(parent, child)).toBe(outstanding);
      } finally {
        lost.answer();
        await lost.finished;
      }
      const [sent] = await fixture.admin`select count(*)::int as n from session_system_updates
        where session_id = ${parent.sessionId} and source_id = ${child.sessionId}
          and kind = 'child_terminal_result'`;
      expect(sent!.n).toBe(1);
    },
  );

  test("a child whose own write is still open reports once that write settled", async () => {
    const parent = await runningTurn();
    const child = await runningTurn({ parent });
    await completeTurn(child);
    await leaveUnknownWrite(child);
    const finalizer = finalizeOnSilentSandbox(child, "credential renewal");
    await finalizer.reached;
    try {
      expect(await childResultsFor(parent, child)).toBe(0);
      await fixture.admin`delete from sandbox_workspace_mutation_admissions
        where session_id = ${child.sessionId}`;
    } finally {
      finalizer.answer();
      await finalizer.finished;
    }
    expect(await childResultsFor(parent, child)).toBe(1);
    await markChildIdle(child);
    expect(await childResultsFor(parent, child)).toBe(1);
  });

  test.each([false, true])(
    "a restart after capture cannot repeat a consumed answer (prior receipt: %p)",
    async (receipt) => {
      const parent = await runningTurn();
      const child = await runningTurn({ parent });
      const finishCommand = await startBackgroundCommand(child);
      await waitForInput(parent);
      await completeTurn(parent);
      await completeTurn(child);
      await fixture.admin`insert into sandbox_leases ${fixture.admin({
        id: crypto.randomUUID(),
        account_id: child.accountId,
        workspace_id: child.workspaceId,
        sandbox_group_id: child.sandboxGroupId,
        backend: "docker",
        expires_at: new Date(Date.now() + 60_000),
      })}`;
      const early = await reportChildResultAtTurnEnd(notifyServices(), child);
      expect(early).not.toBeNull();
      expect(await childResultsFor(parent, child)).toBe(1);
      const resumed = await claimNextTurn(parent);
      await completeTurn(resumed);
      expect(await childResultsFor(parent, child)).toBe(0);
      await appendSessionEvents(app.db, child.workspaceId, child.sessionId, [
        { type: "session.profile_set", payload: { description: "Updated during capture" } },
      ]);
      if (receipt) await markChildIdle(child);
      const capture = await insertWorkspaceCapture(app.db, {
        ...child,
        expectedEpoch: 0,
        revision: 0,
        manifestKey: "manifest",
        blobKeys: [],
        sizeBytes: 0,
        stats: {},
      });
      expect(capture?.events[0]?.type).toBe("workspace.revision.captured");
      // Even the previous control binary uses the newest non-status sequence.
      expect(
        await getSessionSystemUpdateOutboxByDedupeKey(app.db, {
          accountId: child.accountId,
          workspaceId: child.workspaceId,
          dedupeKey: `child-completion:${child.sessionId}:${capture!.events[0]!.sequence}`,
        }),
      ).toMatchObject({
        status: "delivered",
        ...(receipt ? { lineage: { duplicateOfIdleEpisode: early } } : {}),
      });
      // Nothing else runs in the activity, not even its finally block.
      await app.close();
      app = createDb(fixture.appUrl, { searchPath: fixture.schema });
      await markChildIdle(child);
      await markChildIdle(child);
      expect(await childResultsFor(parent, child)).toBe(0);
      await appendSessionEvents(app.db, child.workspaceId, child.sessionId, [
        { type: "sandbox.command.output.delta", payload: { stream: "stdout", chunk: "done" } },
      ]);
      await finishCommand();
      // A redriven finalizer still holds the pre-capture key. Even the old
      // control binary must now find the report at the command event's key.
      await keepChildResultReportedOnce({ db: app.db }, { ...child, episodeKey: early! });
      const [command] =
        await fixture.admin`select max(sequence) as seq from session_events where session_id = ${child.sessionId} and type = 'system.update.pending'`;
      expect(
        await getSessionSystemUpdateOutboxByDedupeKey(app.db, {
          accountId: child.accountId,
          workspaceId: child.workspaceId,
          dedupeKey: `child-completion:${child.sessionId}:${command!.seq}`,
        }),
      ).toMatchObject({ status: "delivered" });
      await markChildIdle(child);
      expect(await childResultsFor(parent, child)).toBe(0);
      const rejected = await appendSessionEventsForTurnAttempt(
        app.db,
        child.workspaceId,
        child.sessionId,
        child.turnId,
        child.executionGeneration,
        child.attemptId,
        [{ type: "agent.message.completed", payload: { text: "late" } }],
      );
      expect(rejected.events[0]?.type).toBe("turn.event.rejected_late");
      await markChildIdle(child);
      expect(await childResultsFor(parent, child)).toBe(0);
      await appendSessionEvents(app.db, child.workspaceId, child.sessionId, [
        { type: "session.title_set", payload: { title: "Reviewed" } },
        { type: "session.profile_set", payload: { description: "Updated" } },
      ]);
      await markChildIdle(child);
      expect(await childResultsFor(parent, child)).toBe(0);
      await queueMessage(child);
      const next = await claimNextTurn(child);
      await completeTurn(next);
      await markChildIdle(next);
      expect(await childResultsFor(parent, child)).toBe(1);
    },
  );

  test("a concurrent idle receipt keeps its original obligation through finalization", async () => {
    const parent = await runningTurn();
    const child = await runningTurn({ parent });
    await completeTurn(child);
    const { workspaceId, sessionId, accountId } = child;
    const episodeKey = await reportChildResultAtTurnEnd(notifyServices(), child);
    expect(episodeKey).not.toBeNull();
    const edit = (db: Database) =>
      appendSessionEvents(db, workspaceId, sessionId, [
        { type: "session.title_set", payload: { title: "Edit" } },
      ]);
    await edit(app.db);
    let move: Promise<void> | undefined;
    let waited = false;
    await app.db.transaction(async (tx) => {
      const db = tx as unknown as Database;
      await edit(db);
      const settled = await settleSessionIdleWithParentOutbox(db, workspaceId, sessionId);
      expect(settled.episodeKey).toBe(episodeKey);
      const [row] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      let done = false;
      move = keepChildResultReportedOnce(notifyServices(), {
        ...child,
        episodeKey: episodeKey!,
      }).finally(() => {
        done = true;
      });
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        if (done) break;
        const [blocked] =
          await fixture.admin`select 1 from pg_stat_activity where datname = current_database() and ${row!.pid} = any(pg_blocking_pids(pid)) limit 1`;
        if (blocked) {
          waited = true;
          break;
        }
        await Bun.sleep(10);
      }
    });
    await move;
    expect(waited).toBe(true);
    expect(
      await getSessionSystemUpdateOutboxByDedupeKey(app.db, {
        workspaceId,
        accountId,
        dedupeKey: `child-completion:${sessionId}:${episodeKey}`,
      }),
    ).toMatchObject({ status: "delivered" });
    await markChildIdle(child);
    expect(await childResultsFor(parent, child)).toBe(1);
  });

  test("post-commit publication failure retains the key needed by an old control worker", async () => {
    const parent = await runningTurn();
    const child = await runningTurn({ parent });
    await completeTurn(child);
    const failures: string[] = [];
    const svc = notifyServices(failures);
    let failed = false;
    svc.bus.publish = async () => {
      failed = true;
      throw new Error("offline");
    };
    const episodeKey = await reportChildResultAtTurnEnd(svc, child);
    expect(failed).toBe(true);
    expect(failures).toHaveLength(1);
    expect(episodeKey).not.toBeNull();
    const [edit] = await appendSessionEvents(app.db, child.workspaceId, child.sessionId, [
      { type: "session.title_set", payload: { title: "Updated" } },
    ]);
    await keepChildResultReportedOnce(svc, { ...child, episodeKey: episodeKey! });
    expect(
      await getSessionSystemUpdateOutboxByDedupeKey(app.db, {
        accountId: child.accountId,
        workspaceId: child.workspaceId,
        dedupeKey: `child-completion:${child.sessionId}:${edit!.sequence}`,
      }),
    ).toMatchObject({ status: "delivered" });
    expect(await childResultsFor(parent, child)).toBe(1);
  });

  test("an older worker stopped after a degraded revision: deliver the original pending obligation", async () => {
    const parent = await runningTurn();
    const child = await runningTurn({ parent });
    await completeTurn(child);
    const { workspaceId, sessionId } = child;
    const first = await settleSessionIdleWithParentOutbox(app.db, workspaceId, sessionId);
    if (first.action !== "settled") throw new Error("child did not settle");
    await appendSessionEvents(app.db, workspaceId, sessionId, [
      { type: "workspace.revision.degraded", payload: { revision: 1 } },
    ]);
    await markChildIdle(child);
    expect(
      await getSessionSystemUpdateOutboxByDedupeKey(app.db, {
        accountId: child.accountId,
        workspaceId,
        dedupeKey: `child-completion:${sessionId}:${first.episodeKey}`,
      }),
    ).toMatchObject({ status: "delivered" });
    expect(await childResultsFor(parent, child)).toBe(1);
  });

  test("a result the parent could not take yet stays owed, and the workflow delivers it once", async () => {
    const parent = await runningTurn();
    const child = await runningTurn({ parent });
    await completeTurn(child);
    const failures: string[] = [];
    await fixture.admin`alter table session_system_updates add constraint test_no_delivery check (kind <> 'child_terminal_result') not valid`;
    try {
      // The child settled in its own commit, so its turn end goes on.
      expect(await reportChildResultAtTurnEnd(notifyServices(failures), child)).not.toBeNull();
      expect(failures).toHaveLength(1);
      expect(
        await fixture.admin`select status from session_system_update_outbox where source_session_id=${child.sessionId}`,
      ).toMatchObject([{ status: "pending" }]);
      expect(await childResultsFor(parent, child)).toBe(0);
    } finally {
      await fixture.admin`alter table session_system_updates drop constraint test_no_delivery`;
    }
    await appendSessionEvents(app.db, child.workspaceId, child.sessionId, [
      { type: "workspace.revision.captured", payload: { revision: 1 } },
    ]);
    await markChildIdle(child);
    await markChildIdle(child);
    expect(await childResultsFor(parent, child)).toBe(1);
    expect(
      await fixture.admin`select id from session_system_update_outbox where source_session_id=${child.sessionId} and status <> 'delivered'`,
    ).toHaveLength(0);
  });

  test("an old reaper with a pending claim before a late snapshot cannot deliver twice", async () => {
    const parent = await runningTurn();
    const child = await runningTurn({ parent });
    await completeTurn(child);
    const { workspaceId, sessionId, accountId } = child;
    const first = await settleSessionIdleWithParentOutbox(app.db, workspaceId, sessionId);
    if (first.action !== "settled") throw new Error("child did not settle");
    const claimed = await getSessionSystemUpdateOutboxByDedupeKey(app.db, {
      accountId,
      workspaceId,
      dedupeKey: `child-completion:${sessionId}:${first.episodeKey}`,
    });
    if (!claimed) throw new Error("missing pending delivery");
    const snapshot = await appendSessionEventsForTurnAttempt(
      app.db,
      workspaceId,
      sessionId,
      child.turnId,
      child.executionGeneration,
      child.attemptId,
      [{ type: "sandbox.box.snapshot", payload: { trigger: "turn-end" } }],
    );
    expect(snapshot.events[0]?.type).toBe("turn.event.rejected_late");
    await markChildIdle(child);
    const replay = await addSessionSystemUpdateWithSourceMutation(
      app.db,
      {
        ...claimed,
        ...sessionSystemUpdateOutboxKindPayload(claimed),
        sessionId: parent.sessionId,
      },
      (tx) =>
        markSessionSystemUpdateOutboxDeliveredInTransaction(tx, { workspaceId, id: claimed.id }),
    );
    expect(replay.reason).toBe("duplicate");
    expect(await childResultsFor(parent, child)).toBe(1);
    // The previous control worker only recognizes the latest event key.
    const newest = String(snapshot.events[0]!.sequence);
    expect(
      await getSessionSystemUpdateOutboxByDedupeKey(app.db, {
        workspaceId,
        accountId,
        dedupeKey: `child-completion:${sessionId}:${newest}`,
      }),
    ).toMatchObject({ status: "delivered" });
    await notifyParentOfChildIdle(notifyServices(), workspaceId, sessionId, newest);
    await markChildIdle(child);
    expect(await childResultsFor(parent, child)).toBe(1);
  });

  test("capture during a held wait does not report before the wake is consumed", async () => {
    const parent = await runningTurn();
    const child = await runningTurn({ parent });
    await waitForInput(child);
    await completeTurn(child);
    await appendSessionEvents(app.db, child.workspaceId, child.sessionId, [
      { type: "workspace.revision.captured", payload: { revision: 0 } },
    ]);
    await markChildIdle(child);
    expect(await childResultsFor(parent, child)).toBe(0);
    await addChildUpdate(child, "child_terminal_result");
    const next = await claimNextTurn(child);
    await completeTurn(next);
    await settleSessionInputWait(app.db, {
      accountId: child.accountId,
      workspaceId: child.workspaceId,
      sessionId: child.sessionId,
      waitTurnId: child.turnId,
      disposition: "superseded",
    });
    await markChildIdle(next);
    await markChildIdle(next);
    expect(await childResultsFor(parent, child)).toBe(1);
  });

  test("a child with more work does not report early", async () => {
    const parent = await runningTurn();
    const goalChild = await runningTurn({ parent, goal: "Finish the audit" });
    await completeTurn(goalChild);
    const waitingChild = await runningTurn({ parent });
    await waitForInput(waitingChild);
    await completeTurn(waitingChild);
    const queuedChild = await runningTurn({ parent });
    await completeTurn(queuedChild);
    await queueMessage(queuedChild);
    for (const child of [goalChild, waitingChild, queuedChild]) {
      expect(
        await reportChildResultAtTurnEnd(notifyServices(), {
          workspaceId: child.workspaceId,
          sessionId: child.sessionId,
          turnId: child.turnId,
          attemptId: child.attemptId,
        }),
      ).toBeNull();
      expect(await childResultsFor(parent, child)).toBe(0);
    }
  });

  test.each([true, false])(
    "a child its command woke finishes its wait, then reports once (finalizer finished: %p)",
    async (finalizerFinished) => {
      const parent = await runningTurn();
      const { child, waitTurnId } = await childWokenByCommand({ parent });
      const { workspaceId, sessionId, accountId } = child;
      const svc = notifyServices();
      const published: string[] = [];
      svc.bus.publish = async (_workspaceId, publishedSessionId, events) => {
        if (publishedSessionId === sessionId) published.push(...events.map((event) => event.type));
      };
      const episodeKey = await reportChildResultAtTurnEnd(svc, child);
      const [finished, ...more] = await waitFinishedEvents(child);
      expect(more).toEqual([]);
      expect(finished!.payload).toMatchObject({ waitTurnId, outcome: "input" });
      expect(episodeKey).toBe(String(finished!.sequence));
      expect(published[0]).toBe("session.wait.finished");
      expect(await childResultsFor(parent, child)).toBe(1);
      expect(await reportChildResultAtTurnEnd(svc, child)).toBe(episodeKey);
      await appendSessionEvents(app.db, workspaceId, sessionId, [
        { type: "sandbox.box.snapshot", payload: { trigger: "turn-end" } },
      ]);
      if (finalizerFinished) {
        await keepChildResultReportedOnce(svc, { ...child, episodeKey: episodeKey! });
      }
      expect((await peekSessionWork(app.db, workspaceId, sessionId)).kind).toBe("idle");
      // An older worker that peeked before the report still settles the wait.
      expect(
        await settleSessionInputWait(app.db, {
          accountId,
          workspaceId,
          sessionId,
          waitTurnId,
          disposition: "superseded",
        }),
      ).toEqual({ action: "stale", events: [] });
      await workflowAfterTurn(child);
      await workflowAfterTurn(child);
      expect(await reportsEverSent(parent, child)).toBe(1);
      expect(await waitFinishedEvents(child)).toHaveLength(1);
    },
  );

  test("an idle settlement that finds a superseded wait finishes it before it reports", async () => {
    const parent = await runningTurn();
    const { child } = await childWokenByCommand({ parent });
    await markChildIdle(child);
    await workflowAfterTurn(child);
    expect(await reportsEverSent(parent, child)).toBe(1);
    expect(await waitFinishedEvents(child)).toHaveLength(1);
  });

  test("the turn-end report and the workflow's own settlement meet without a second report", async () => {
    for (let round = 0; round < 12; round += 1) {
      const parent = await runningTurn();
      const { child } = await childWokenByCommand({ parent });
      await Promise.all([
        reportChildResultAtTurnEnd(notifyServices(), child),
        workflowAfterTurn(child),
      ]);
      await workflowAfterTurn(child);
      expect(await reportsEverSent(parent, child)).toBe(1);
      expect(await waitFinishedEvents(child)).toHaveLength(1);
    }
  });

  test.each(["held", "due"] as const)(
    "a %s wait that a person's turn did not end still holds the report",
    async (wait) => {
      const parent = await runningTurn();
      const first = await runningTurn({ parent });
      await waitForInput(first);
      await completeTurn(first);
      await queueMessage(first);
      const child = await claimNextTurn(first);
      await completeTurn(child);
      if (wait === "due") {
        await updateSession(child, { input_wait_until: new Date(Date.now() - 1000) });
      }
      expect(await reportChildResultAtTurnEnd(notifyServices(), child)).toBeNull();
      await markChildIdle(child);
      expect(await reportsEverSent(parent, child)).toBe(0);
      expect(await waitFinishedEvents(child)).toEqual([]);
    },
  );

  test("a child its command woke does not report early while it has more work", async () => {
    const parent = await runningTurn();
    const goalChild = await childWokenByCommand({ parent, goal: "Finish the audit" });
    const queuedChild = await childWokenByCommand({ parent });
    await queueMessage(queuedChild.child);
    const noticeChild = await childWokenByCommand({ parent });
    await addChildUpdate(noticeChild.child, "child_progress");
    const resultChild = await childWokenByCommand({ parent });
    await addChildUpdate(resultChild.child, "child_terminal_result");
    for (const { child } of [goalChild, queuedChild, noticeChild, resultChild]) {
      expect(await reportChildResultAtTurnEnd(notifyServices(), child)).toBeNull();
      expect(await reportsEverSent(parent, child)).toBe(0);
      expect(await waitFinishedEvents(child)).toEqual([]);
    }
  });

  test("a report the parent could not take yet still finishes the superseded wait", async () => {
    const parent = await runningTurn();
    const { child } = await childWokenByCommand({ parent });
    const failures: string[] = [];
    await fixture.admin`alter table session_system_updates add constraint test_no_delivery check (kind <> 'child_terminal_result') not valid`;
    try {
      expect(await reportChildResultAtTurnEnd(notifyServices(failures), child)).not.toBeNull();
      expect(failures).toHaveLength(1);
    } finally {
      await fixture.admin`alter table session_system_updates drop constraint test_no_delivery`;
    }
    expect(await waitFinishedEvents(child)).toHaveLength(1);
    expect(await reportsEverSent(parent, child)).toBe(0);
    await workflowAfterTurn(child);
    expect(await reportsEverSent(parent, child)).toBe(1);
    expect(await waitFinishedEvents(child)).toHaveLength(1);
  });

  test("Pause and Resume after a report do not report the same result again", async () => {
    const parent = await runningTurn();
    const child = await runningTurn({ parent });
    await completeTurn(child);
    expect(await reportChildResultAtTurnEnd(notifyServices(), child)).not.toBeNull();
    await workflowAfterTurn(child);
    for (let round = 0; round < 2; round += 1) {
      await pauseAndResume(child);
      await workflowAfterTurn(child);
      await workflowAfterTurn(child);
      expect(await reportsEverSent(parent, child)).toBe(1);
    }
    // An older control worker computes the newest event's key and finds it told.
    const [newest] = await fixture.admin<{ sequence: number }[]>`
      select max(sequence)::int as sequence from session_events
      where session_id = ${child.sessionId} and type <> 'session.status.changed'`;
    const key = String(newest!.sequence);
    expect(
      await getSessionSystemUpdateOutboxByDedupeKey(app.db, {
        accountId: child.accountId,
        workspaceId: child.workspaceId,
        dedupeKey: `child-completion:${child.sessionId}:${key}`,
      }),
    ).toMatchObject({ status: "delivered" });
    await notifyParentOfChildIdle(notifyServices(), child.workspaceId, child.sessionId, key);
    expect(await reportsEverSent(parent, child)).toBe(1);
  });

  test.each(["message queued while paused", "message after Resume", "Steer", "child result"])(
    "work after Pause and Resume reports once more: %s",
    async (work) => {
      const parent = await runningTurn();
      const first = await runningTurn({ parent });
      await completeTurn(first);
      await workflowAfterTurn(first);
      if (work === "message queued while paused") {
        await control(first, "pause");
        await queueMessage(first);
        await control(first, "resume");
      } else {
        await pauseAndResume(first);
        await workflowAfterTurn(first);
        if (work === "child result") await addChildUpdate(first, "child_terminal_result");
        else await queueMessage(first, work === "Steer" ? "steer" : "send");
      }
      const child = await claimNextTurn(first);
      expect(await reportsEverSent(parent, child)).toBe(1);
      await completeTurn(child);
      expect(await reportChildResultAtTurnEnd(notifyServices(), child)).not.toBeNull();
      await workflowAfterTurn(child);
      await pauseAndResume(child);
      await workflowAfterTurn(child);
      expect(await reportsEverSent(parent, child)).toBe(2);
    },
  );

  test("a goal continued after Pause and Resume reports once more", async () => {
    const parent = await runningTurn();
    const first = await runningTurn({ parent, goal: "Finish the audit" });
    await setGoal(first, "paused");
    await completeTurn(first);
    await workflowAfterTurn(first);
    await pauseAndResume(first);
    await workflowAfterTurn(first);
    expect(await reportsEverSent(parent, first)).toBe(1);
    await setGoal(first, "active");
    const continued = await materializeGoalContinuation(app.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      sessionId: first.sessionId,
      workflowId: `session-${first.sessionId}`,
      defaultMaxAutoContinuations: null,
      budgetBlocked: null,
      policy: {
        model: "test-model",
        reasoningEffort: "low",
        latencyMode: "standard",
        tools: [],
        sandboxBackend: "none",
      },
      prompt: (goal) => `continue ${goal.text}`,
    });
    expect(continued.action).toBe("continue");
    const child = await claimNextTurn(first);
    await setGoal(child, "completed");
    await completeTurn(child);
    await workflowAfterTurn(child);
    await pauseAndResume(child);
    await workflowAfterTurn(child);
    expect(await reportsEverSent(parent, child)).toBe(2);
  });

  test("a result the child finished under Pause is reported after Resume", async () => {
    const parent = await runningTurn();
    const child = await runningTurn({ parent });
    await completeTurn(child);
    await control(child, "pause");
    expect(await reportChildResultAtTurnEnd(notifyServices(), child)).toBeNull();
    await workflowAfterTurn(child);
    expect(await reportsEverSent(parent, child)).toBe(0);
    await control(child, "resume");
    await workflowAfterTurn(child);
    await workflowAfterTurn(child);
    expect(await reportsEverSent(parent, child)).toBe(1);
  });

  test("a report still waiting to be sent goes out once after Pause and Resume", async () => {
    const parent = await runningTurn();
    const child = await runningTurn({ parent });
    await completeTurn(child);
    await settleUnsent(child);
    await pauseAndResume(child);
    await workflowAfterTurn(child);
    await workflowAfterTurn(child);
    expect(await reportsEverSent(parent, child)).toBe(1);
  });

  test.each([false, true])(
    "a report that could not be sent is sent again after Pause and Resume (receipt written: %p)",
    async (receipt) => {
      const parent = await runningTurn();
      const child = await runningTurn({ parent });
      await completeTurn(child);
      const dedupeKey = await settleUnsent(child);
      if (receipt) {
        await appendSessionEvents(app.db, child.workspaceId, child.sessionId, [
          { type: "workspace.revision.captured", payload: { revision: 0 } },
        ]);
        expect(await settleUnsent(child)).toBe(dedupeKey);
      }
      const failed = await fixture.admin`update session_system_update_outbox
        set status = 'failed' where dedupe_key = ${dedupeKey} returning id`;
      expect(failed).toHaveLength(1);
      await pauseAndResume(child);
      await workflowAfterTurn(child);
      await workflowAfterTurn(child);
      expect(await reportsEverSent(parent, child)).toBe(1);
    },
  );

  test.each([false, true])(
    "a report the parent could not take in is sent again after Pause and Resume (receipt written: %p)",
    async (receipt) => {
      const parent = await runningTurn();
      const child = await runningTurn({ parent });
      await completeTurn(child);
      await workflowAfterTurn(child);
      if (receipt) {
        await appendSessionEvents(app.db, child.workspaceId, child.sessionId, [
          { type: "workspace.revision.captured", payload: { revision: 0 } },
        ]);
        await workflowAfterTurn(child);
      }
      expect(await reportsEverSent(parent, child)).toBe(1);
      // Its delivery stands, but the parent's own update failed before a turn read it.
      const failed = await fixture.admin`update session_system_updates
        set state = 'failed' where session_id = ${parent.sessionId}
          and source_id = ${child.sessionId} and state = 'pending' returning id`;
      expect(failed).toHaveLength(1);
      await workflowAfterTurn(child);
      expect(await reportsEverSent(parent, child)).toBe(1);
      for (let round = 0; round < 2; round++) {
        await pauseAndResume(child);
        await workflowAfterTurn(child);
        await workflowAfterTurn(child);
        expect(await reportsEverSent(parent, child)).toBe(2);
      }
    },
  );

  test.each([
    ["finalizer", false],
    ["finalizer", true],
    ["capture", false],
    ["capture", true],
  ] as const)(
    "a failed report whose key moved at turn end is sent again after Resume (moved by %s, receipt written: %p)",
    async (movedBy, receipt) => {
      const parent = await runningTurn();
      const child = await runningTurn({ parent });
      await completeTurn(child);
      const early = await reportChildResultAtTurnEnd(notifyServices(), child);
      expect(early).not.toBeNull();
      const rename = async (revision: number) => {
        if (movedBy === "capture") {
          await fixture.admin`insert into sandbox_leases ${fixture.admin({
            id: crypto.randomUUID(),
            account_id: child.accountId,
            workspace_id: child.workspaceId,
            sandbox_group_id: child.sandboxGroupId,
            backend: "docker",
            expires_at: new Date(Date.now() + 60_000),
          })} on conflict do nothing`;
          await insertWorkspaceCapture(app.db, {
            ...child,
            expectedEpoch: 0,
            revision,
            manifestKey: `manifest-${revision}`,
            blobKeys: [],
            sizeBytes: 0,
            stats: {},
          });
        } else {
          await appendSessionEvents(app.db, child.workspaceId, child.sessionId, [
            { type: "workspace.revision.captured", payload: { revision } },
          ]);
          await keepChildResultReportedOnce(notifyServices(), { ...child, episodeKey: early! });
        }
      };
      // Twice: the second move must not forget the key the parent knows.
      await rename(0);
      await rename(1);
      const [moved] = await fixture.admin`select dedupe_key from session_system_update_outbox
        where source_session_id = ${child.sessionId}`;
      expect(moved!.dedupe_key).not.toBe(`child-completion:${child.sessionId}:${early}`);
      if (receipt) {
        await appendSessionEvents(app.db, child.workspaceId, child.sessionId, [
          { type: "session.title_set", payload: { title: "Edit" } },
        ]);
      }
      await workflowAfterTurn(child);
      const failed = await fixture.admin`update session_system_updates
        set state = 'failed' where session_id = ${parent.sessionId}
          and source_id = ${child.sessionId} and state = 'pending' returning id`;
      expect(failed).toHaveLength(1);
      await workflowAfterTurn(child);
      expect(await reportsEverSent(parent, child)).toBe(1);
      for (let round = 0; round < 2; round++) {
        await pauseAndResume(child);
        await workflowAfterTurn(child);
        await workflowAfterTurn(child);
        expect(await reportsEverSent(parent, child)).toBe(2);
      }
    },
  );
});
