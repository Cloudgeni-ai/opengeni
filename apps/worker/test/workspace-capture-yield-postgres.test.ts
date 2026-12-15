// The turn-end workspace capture yields exactly when the post-turn peek would
// start the next turn. Finalization polls `createTurnEndNextTurnProbe` from
// `captureWhileIdle` after the turn has settled, so each case starts from that
// real turn-end state: a settled turn, its wait if it declared one, and the
// input that arrives. Real PostgreSQL in the production RLS posture.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type postgres from "postgres";
import {
  addSessionSystemUpdate,
  adoptConnectedMachineSessionBackgroundCommand,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  createTurnEndNextTurnProbe,
  initializeSessionStartAtomically,
  settleConnectedMachineSessionBackgroundCommand,
  submitHumanPromptInTransaction,
  waitForSessionInputWithEvent,
  withWorkspaceSubjectSessionActivityRls,
} from "@opengeni/db";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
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

/** A session whose only turn is running: the turn whose end captures. */
async function runningTurn() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "test",
    accountExternalId: `account-${suffix}`,
    accountName: "Capture yield",
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Capture yield",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(app.db, {
    accountId: grant.accountId,
    workspaceId,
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
    turnId: claim.turn.id,
    triggerEventId: claim.turn.triggerEventId,
    executionGeneration: claim.turn.executionGeneration,
    attemptId,
  };
}
type Turn = Awaited<ReturnType<typeof runningTurn>>;

function attemptActor(turn: Turn) {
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

/** The turn ends asking a person a question (request_human_input). */
async function askPerson(turn: Turn): Promise<void> {
  const requestId = crypto.randomUUID();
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
        { id: requestId, toolCallId: "human-call-1", questions, allowSkip: false, expiresAt: null },
      ],
    },
    events: [
      {
        type: "session.humanInput.requested",
        payload: { request: { id: requestId, questions, allowSkip: false, expiresAt: null } },
      },
      { type: "session.status.changed", payload: { status: "requires_action" } },
    ],
  });
  if (settled.action !== "settled") throw new Error(`turn did not settle: ${settled.action}`);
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

async function queueMessage(turn: Turn): Promise<void> {
  await withWorkspaceSubjectSessionActivityRls(app.db, turn.workspaceId, turn.subjectId, (db) =>
    db.transaction((tx) =>
      submitHumanPromptInTransaction(tx as unknown as typeof db, {
        accountId: turn.accountId,
        workspaceId: turn.workspaceId,
        sessionId: turn.sessionId,
        subjectId: turn.subjectId,
        actor: { type: "human", subjectId: turn.subjectId },
        operationKey: `send-${crypto.randomUUID()}`,
        delivery: "send",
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
async function captureAtTurnEnd(turn: Turn, blockMs: number) {
  const startedAt = performance.now();
  let yielded = false;
  await captureWhileIdle({
    hasPendingWork: createTurnEndNextTurnProbe(
      app.db,
      turn.workspaceId,
      turn.sessionId,
      turn.turnId,
    ),
    capture: (signal) =>
      new Promise<void>((resolve) => {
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
 * long the capture went on after the input arrived. */
async function arriveDuringCapture(turn: Turn, arrive: () => Promise<void>) {
  const capture = captureAtTurnEnd(turn, 20_000);
  await Bun.sleep(300);
  const arrivedAt = performance.now();
  await arrive();
  const { yielded } = await capture;
  return { yielded, afterArrivalMs: performance.now() - arrivedAt };
}

describe("the turn-end capture yields exactly when the next turn would start", () => {
  test("a child result that arrives during the capture stops it within a second", async () => {
    const turn = await runningTurn();
    await completeTurn(turn);
    const result = await arriveDuringCapture(turn, () =>
      addChildUpdate(turn, "child_terminal_result"),
    );
    expect(result.yielded).toBe(true);
    expect(result.afterArrivalMs).toBeLessThan(1_000);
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
