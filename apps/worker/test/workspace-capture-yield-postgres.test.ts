// The turn-end workspace capture yields to the next turn. It polls
// `sessionHasPendingWorkBesideTurn`, the predicate finalization passes to
// `captureWhileIdle`, so a queued message or a machine input that makes the
// session runnable at once (a child result, an agent message) stops it, and a
// deferred notice does not. Real PostgreSQL in the production RLS posture.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  addSessionSystemUpdate,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  sessionHasPendingWorkBesideTurn,
  submitHumanPromptInTransaction,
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
  const claim = await claimSessionWorkForAttempt(app.db, workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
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
  };
}
type Turn = Awaited<ReturnType<typeof runningTurn>>;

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

/** Runs the turn-end capture with a stub that blocks until it is told to stop
 * or `blockMs` passes. Returns how long the capture ran and whether it yielded. */
async function captureAtTurnEnd(turn: Turn, blockMs: number) {
  const startedAt = performance.now();
  let yielded = false;
  await captureWhileIdle({
    hasPendingWork: () =>
      sessionHasPendingWorkBesideTurn(app.db, turn.workspaceId, turn.sessionId, turn.turnId),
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

describe("turn-end workspace capture yields to the next turn", () => {
  test("a child result that arrives during capture stops it within a second", async () => {
    const turn = await runningTurn();
    expect(
      await sessionHasPendingWorkBesideTurn(app.db, turn.workspaceId, turn.sessionId, turn.turnId),
    ).toBe(false);
    // No queued turn: only the child's result is waiting for this session.
    const capture = captureAtTurnEnd(turn, 20_000);
    await Bun.sleep(300);
    const arrivedAt = performance.now();
    await addChildUpdate(turn, "child_terminal_result");
    const { yielded } = await capture;
    expect(yielded).toBe(true);
    expect(performance.now() - arrivedAt).toBeLessThan(1_000);
  });

  test("a child result already pending skips the capture", async () => {
    const turn = await runningTurn();
    await addChildUpdate(turn, "child_terminal_result");
    const { elapsedMs } = await captureAtTurnEnd(turn, 20_000);
    expect(elapsedMs).toBeLessThan(1_000);
  });

  test("a deferred child notice does not interrupt the capture", async () => {
    const turn = await runningTurn();
    await addChildUpdate(turn, "child_progress");
    const { elapsedMs, yielded } = await captureAtTurnEnd(turn, 1_000);
    expect(yielded).toBe(false);
    expect(elapsedMs).toBeGreaterThanOrEqual(900);
  });

  test("a queued message still stops the capture", async () => {
    const turn = await runningTurn();
    const capture = captureAtTurnEnd(turn, 20_000);
    await Bun.sleep(300);
    const queuedAt = performance.now();
    await queueMessage(turn);
    const { yielded } = await capture;
    expect(yielded).toBe(true);
    expect(performance.now() - queuedAt).toBeLessThan(1_000);
  });
});
