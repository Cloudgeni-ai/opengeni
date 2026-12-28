import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client, Connection } from "@temporalio/client";
import { ApplicationFailure } from "@temporalio/activity";
import { NativeConnection, Worker } from "@temporalio/worker";
import { startTestServices, type TestServices } from "@opengeni/testing/compose";
import { waitFor } from "@opengeni/testing/process";
import { currentActivityContext } from "../../apps/worker/src/activities/streaming";
import {
  CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES,
  createTurnWorkerTuner,
} from "../../apps/worker/src/concurrency";
import { documentIndexRoundWorkflowId } from "../../apps/worker/src/document-index-contract";
import { createWorkerWorkflowStarts } from "../../apps/worker/src/workflow-starts";
import { turnTaskQueue } from "../../apps/worker/src/workflows/activities";
import { CAPACITY_WAIT_RUN_HISTORY_EVENTS } from "../../apps/worker/src/workflows/session";
import { preClaimAdmissionFailure } from "../../apps/worker/src/activities/agent-turn/errors/pre-claim";
import { captureWhileIdle } from "../../apps/worker/src/activities/workspace-capture";
import {
  addSessionSystemUpdate,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createSession,
  createTurnEndGoalContinuation,
  createTurnEndNextTurnProbe,
  initializeSessionStartAtomically,
  materializeGoalContinuation,
  namingRefusedUpdate,
  SessionEventPersistenceError,
  type Database,
} from "@opengeni/db";
import {
  POST_CLAIM_DATABASE_RECOVERY_FAILURE_MESSAGE,
  POST_CLAIM_DATABASE_RECOVERY_FAILURE_TYPE,
  PRE_CLAIM_FAILURE_MESSAGE,
  PRE_CLAIM_FAILURE_TYPE,
  SESSION_READ_ONLY_FAILURE_MESSAGE,
  SESSION_READ_ONLY_FAILURE_TYPE,
} from "../../apps/worker/src/activities/types";
import {
  acquireOrchestratorTestDatabase,
  openPostgresJobClient,
  orchestratorTestBackend,
  postgresJobWorker,
  postgresTestWorker,
  postgresWorkflowClient,
  type OrchestratorTestDatabase,
  type PostgresJobClient,
  type PostgresTestWorkerOptions,
} from "./helpers/orchestrator";

// An ungraceful worker death cannot be faked by throwing a TimeoutFailure
// from the activity (the worker coerces thrown activity errors into
// ApplicationFailure via ensureApplicationFailure), so the worker-death tests
// produce the REAL failure shape: the mock turn activity hangs without ever
// heartbeating and the Temporal server closes it with a heartbeat timeout
// (the session workflow's proxy sets heartbeatTimeout to 2 minutes), delivering an
// ActivityFailure whose cause is a TimeoutFailure with timeoutType HEARTBEAT
// — exactly what a SIGKILLed worker produces. The hang rejects on the late
// worker cancellation so ignored local completion cannot mutate fake durable
// state, while still allowing the test worker to drain at the end.
async function hangWithoutHeartbeating(): Promise<{ status: string }> {
  await new Promise<void>((_resolve, reject) => {
    const signal = currentActivityContext()?.cancellationSignal;
    if (!signal || signal.aborted) {
      reject(new Error("simulated dead worker activity cancelled after timeout"));
      return;
    }
    signal.addEventListener(
      "abort",
      () => reject(new Error("simulated dead worker activity cancelled after timeout")),
      { once: true },
    );
  });
  throw new Error("unreachable simulated dead worker completion");
}

// The end-to-end ownership chain has two independently bounded phases: the
// server may spend the full two-minute heartbeat window detecting the dead turn
// worker, then the control-plane recovery activity has its own two-minute
// start-to-close contract. Leave scheduling and worker-drain slack after both
// phases so a loaded CI host cannot cancel a valid recovery at the boundary.
// This finite test ceiling does not change either runtime timeout.
const workerDeathTestTimeoutMs = 360_000;

// The full real-service integration command runs API, upload, and database
// suites before Temporal. On a saturated shared host, an ordinary workflow can
// spend more than 30s waiting for its first tasks even though the same recovery
// case completes in ~6s in the Temporal-only suite. Keep a finite suite-local
// ceiling that covers that scheduling variance without changing any runtime
// timeout, retry contract, or behavioral assertion.
const temporalWorkflowTestTimeoutMs = 60_000;

// A wait that baselined away a wake would hang until its far deadline; fail
// such a regression well inside the test ceiling with a clear message.
const staleWaitFailFastMs = 30_000;

async function resultWithin(handle: { result: () => Promise<unknown> }, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      handle.result(),
      new Promise((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`workflow still waiting after ${ms}ms: a wake was lost`)),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
// Capacity-wait protocol cases assert wake/reconcile ordering, not the herd
// spread. The test-only workflow input disables the up-to-30s/60s jitter so a
// real-server run does not pay it on every wake (the bound itself is unit
// tested in apps/worker/test/session-capacity-wake-jitter.test.ts).
const noCapacityWakeJitter = { capacityWakeJitterMaxMs: 0 } as const;
// This proof spans initial activity admission, cancellation-wait observation,
// and replacement admission. Each phase gets the same loaded-runner allowance
// above; the outer ceiling leaves enough room for two delayed polls plus drain.
const quiescenceReceiptTestTimeoutMs = 120_000;
const workflowDefinitionsPath = new URL("../../apps/worker/src/workflows.ts", import.meta.url)
  .pathname;
const legacySandboxReaperWorkflowPath = new URL(
  "../../apps/worker/test/fixtures/legacy-sandbox-reaper-workflow.ts",
  import.meta.url,
).pathname;

// This case follows two real 125-second heartbeat-timeout proofs. Temporal can
// take more than the general 30-second budget to poll and drain its next worker
// after that accumulated load, even though the same workflow finishes in ~12s
// in isolation. Keep the bound finite and scoped to this one idle-Pause proof.
const postHeartbeatIdlePauseTestTimeoutMs = 60_000;

// Goal-continuation cases run real workflow timers and activities after the two
// long heartbeat-recovery proofs. On a loaded shared runner, task polling and
// worker drain can legitimately exceed the general 30s test ceiling even though
// the workflow's delay and settlement assertions still pass. Keep a finite,
// narrowly scoped ceiling so a timed-out test cannot strand its worker and
// cascade into the following cases; this does not change any runtime timeout.
const goalContinuationTestTimeoutMs = 60_000;

// continueAsNew tests legitimately span a continueAsNew chain (the handle only
// resolves on the FINAL run) before the
// continued run re-claims the durable-queue turn that arrived after the
// boundary. Run last after two real heartbeat-timeout proofs, a loaded host can
// spend more than 120s polling and draining the three-run chain even though the
// same case completes in ~38s in isolation. Keep a finite, suite-local ceiling
// so a timed-out worker cannot cascade into the following boundary proofs; this
// does not change any runtime timeout or workflow assertion.
const continueAsNewTestTimeoutMs = 240_000;

// OPENGENI_ORCHESTRATOR=postgres runs these scenarios against the Postgres
// orchestrator (docs/postgres-orchestrator.md) on a real database instead of
// Temporal: session workflows on the coordinator and turn runner, every other
// workflow type on the job engine. Assertions on Temporal history (timers,
// patch markers, continue-as-new input, replay) run on Temporal only.
// Cases that only test Temporal internals stay Temporal-only:
// - "replays historical three-field document index workflow history": replays a
//   recorded Temporal history; the job engine keeps no history to replay.
// - "sandbox reaper schedule is replay-safe in both rolling-deploy directions":
//   replays histories across two workflow bundles; jobs have no replay.
// - "scheduled fires from before start pacing replay on the current workflow;
//   paced fires pin the patch": Temporal patch markers and replay of a legacy
//   bundle; pacing behaviour itself is ported (the paced start slot case).
// - "workflow-wake dispatcher replays frozen pre-upgrade histories including the
//   old completion boundary": replays histories recorded by a legacy bundle.
const backend = orchestratorTestBackend();
const temporalOnlyTest = backend === "postgres" ? test.skip : test;
let orchestratorDatabase: OrchestratorTestDatabase | undefined;
let orchestratorJobs: PostgresJobClient | undefined;

function sessionClient(connection: Connection): Client {
  if (backend === "postgres") {
    if (!orchestratorDatabase || !orchestratorJobs) {
      throw new Error("the orchestrator test database is not ready");
    }
    return postgresWorkflowClient(orchestratorDatabase.db, orchestratorJobs) as unknown as Client;
  }
  return new Client({ connection });
}

describe("Temporal workflow integration", () => {
  let services: TestServices;
  let connection: Connection;
  let nativeConnection: NativeConnection;

  beforeAll(async () => {
    if (backend === "postgres") {
      orchestratorDatabase = await acquireOrchestratorTestDatabase("temporal-workflow");
      orchestratorJobs = await openPostgresJobClient(orchestratorDatabase);
      return;
    }
    const externalTemporalHost = process.env.OPENGENI_TEST_TEMPORAL_HOST?.trim();
    services = externalTemporalHost
      ? ({
          temporalHost: externalTemporalHost,
          down: async () => undefined,
        } as TestServices)
      : await startTestServices({ temporal: true });
    connection = await Connection.connect({ address: services.temporalHost });
    nativeConnection = await NativeConnection.connect({
      address: services.temporalHost,
    });
  }, 300_000);

  afterAll(async () => {
    await orchestratorJobs?.close();
    await orchestratorDatabase?.close();
    await connection?.close();
    await nativeConnection?.close();
    await services?.down();
  }, 60_000);

  test(
    "dispatches initial and follow-up user message activities",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const calls: unknown[] = [];
      const claimedEvents: string[] = [];
      const queuedTurns = [queuedTurn("event-1")];
      const admission = createTurnAdmission(queuedTurns, async (input, turn) => {
        calls.push(input);
        claimedEvents.push(turn.triggerEventId);
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const options = {
          taskQueue,
          workflowId: `wf-${crypto.randomUUID()}`,
          args: [{ ...scope, sessionId: crypto.randomUUID() }],
        };
        await client.workflow.start("sessionWorkflow", options);
        await waitFor(() => calls.length === 1);
        queuedTurns.push(queuedTurn("event-2"));
        // Normal idle may already have closed. Production wakes the same
        // durable session with signalWithStart, not a grace-window-only signal.
        const followUp = await client.workflow.signalWithStart("sessionWorkflow", {
          ...options,
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          signal: "userMessage",
          signalArgs: ["event-2"],
        });
        await followUp.result();
        expect(calls).toHaveLength(2);
        expect(claimedEvents).toEqual(["event-1", "event-2"]);
        expect(queuedTurns).toEqual([]);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "starts the next turn promptly when a child result arrives during the turn-end capture",
    async () => {
      // Both engines dispatch the next turn only once the turn activity
      // returns, after its turn-end workspace capture. That capture must yield
      // to machine input that makes the session runnable at once, as it does
      // to a queued message, instead of running to its own end (here 10s).
      const owned =
        backend === "postgres" ? null : await acquireOrchestratorTestDatabase("capture-yield");
      const db = (owned ?? orchestratorDatabase)?.db;
      if (!db) throw new Error("the capture-yield test database is not ready");
      try {
        const session = await captureYieldSession(db);
        const taskQueue = `workflow-test-${crypto.randomUUID()}`;
        const queuedTurns = [queuedTurn("event-1")];
        const startedAt: number[] = [];
        let turnEndedAt = 0;
        const admission = createTurnAdmission(queuedTurns, async () => {
          startedAt.push(performance.now());
          if (startedAt.length > 1) return { status: "idle" };
          // The child's result commits while this turn runs; the next turn
          // delivers it. The turn settles, then its end captures.
          await addCaptureYieldChildResult(db, session);
          queuedTurns.push(queuedTurn("child-result"));
          await completeCaptureYieldTurn(db, session);
          turnEndedAt = performance.now();
          await captureWhileIdle({
            hasPendingWork: createTurnEndNextTurnProbe(db, session.workspaceId, session.sessionId, {
              turnId: session.turnId,
              attemptId: session.attemptId,
            }),
            capture: (signal) =>
              new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 10_000);
                signal.addEventListener(
                  "abort",
                  () => {
                    clearTimeout(timer);
                    resolve();
                  },
                  { once: true },
                );
              }),
          });
          return { status: "idle" };
        });
        const worker = await testWorker(nativeConnection, taskQueue, {
          ...admission.activities,
          markSessionIdle: async () => undefined,
          failSessionAttempt: async () => undefined,
          settleSessionInterruptions: async () => ({ action: "continue" as const }),
        });
        const run = worker.run();
        try {
          await sessionClient(connection).workflow.start("sessionWorkflow", {
            taskQueue,
            workflowId: `wf-${crypto.randomUUID()}`,
            args: [{ ...workflowScope(), sessionId: crypto.randomUUID() }],
          });
          await waitFor(() => startedAt.length === 2, { timeoutMs: 20_000 });
          expect(startedAt[1]! - turnEndedAt).toBeLessThan(2_000);
        } finally {
          worker.shutdown();
          await run;
        }
      } finally {
        await owned?.close();
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "starts a goal's next turn promptly instead of after the turn-end capture",
    async () => {
      // A turn that ends with only its goal's next continuation armed runs the
      // workflow's goal step from the capture's gate, so the continuation does
      // not wait for the capture (here 10s) to end first.
      const owned =
        backend === "postgres" ? null : await acquireOrchestratorTestDatabase("goal-yield");
      const db = (owned ?? orchestratorDatabase)?.db;
      if (!db) throw new Error("the goal-yield test database is not ready");
      try {
        const session = await captureYieldSession(db, { goal: "Ship the release" });
        const taskQueue = `workflow-test-${crypto.randomUUID()}`;
        const queuedTurns = [queuedTurn("event-1")];
        const startedAt: number[] = [];
        let turnEndedAt = 0;
        let continued = false;
        // The goal step (maybeContinueGoal): the durable continuation, which
        // the stub admission then runs as the next turn.
        const continueGoal = async () => {
          if (continued) return { action: "none" };
          const decision = await materializeGoalContinuation(db, {
            accountId: session.accountId,
            workspaceId: session.workspaceId,
            sessionId: session.sessionId,
            workflowId: `session-${session.sessionId}`,
            defaultMaxAutoContinuations: null,
            budgetBlocked: null,
            policy: {
              model: "test-model",
              reasoningEffort: "low",
              latencyMode: "standard",
              tools: [],
              sandboxBackend: "none",
            },
            prompt: (goal, count) => `continue ${goal.text} (${count})`,
          });
          if (decision.action === "continue") {
            continued = true;
            queuedTurns.push(queuedTurn("goal-continuation"));
          }
          return { action: decision.action };
        };
        const admission = createTurnAdmission(queuedTurns, async () => {
          startedAt.push(performance.now());
          if (startedAt.length > 1) return { status: "idle" };
          await completeCaptureYieldTurn(db, session);
          turnEndedAt = performance.now();
          await captureWhileIdle({
            hasPendingWork: createTurnEndNextTurnProbe(
              db,
              session.workspaceId,
              session.sessionId,
              { turnId: session.turnId, attemptId: session.attemptId },
              { goal: createTurnEndGoalContinuation(continueGoal) },
            ),
            capture: (signal) =>
              new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 10_000);
                signal.addEventListener(
                  "abort",
                  () => {
                    clearTimeout(timer);
                    resolve();
                  },
                  { once: true },
                );
              }),
          });
          return { status: "idle" };
        });
        const worker = await testWorker(nativeConnection, taskQueue, {
          ...admission.activities,
          maybeContinueGoal: continueGoal,
          markSessionIdle: async () => undefined,
          failSessionAttempt: async () => undefined,
          settleSessionInterruptions: async () => ({ action: "continue" as const }),
        });
        const run = worker.run();
        try {
          await sessionClient(connection).workflow.start("sessionWorkflow", {
            taskQueue,
            workflowId: `wf-${crypto.randomUUID()}`,
            args: [{ ...workflowScope(), sessionId: crypto.randomUUID() }],
          });
          await waitFor(() => startedAt.length === 2, { timeoutMs: 20_000 });
          expect(continued).toBe(true);
          expect(startedAt[1]! - turnEndedAt).toBeLessThan(2_000);
        } finally {
          worker.shutdown();
          await run;
        }
      } finally {
        await owned?.close();
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "waits for approval before resuming a requires_action segment",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const calls: unknown[] = [];
      const queuedTurns = [queuedTurn("event-1")];
      const admission = createTurnAdmission(queuedTurns, async (input) => {
        calls.push(input);
        return { status: calls.length === 1 ? "requires_action" : "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `wf-${crypto.randomUUID()}`,
          args: [
            {
              ...scope,
              sessionId: crypto.randomUUID(),
              initialEventId: "event-1",
            },
          ],
        });
        await waitFor(() => calls.length === 1);
        await Bun.sleep(300);
        expect(calls).toHaveLength(1);
        admission.approve("approval-event");
        await handle.signal("approvalDecision", "approval-event");
        await waitFor(() => calls.length === 2);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "resumes when the approval commits and signals while the parking peek is in flight",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const workflowId = `wf-${crypto.randomUUID()}`;
      const client = sessionClient(connection);
      const calls: Array<{ trigger: unknown }> = [];
      const admission = createTurnAdmission([queuedTurn("event-1")], async (input) => {
        calls.push({ trigger: input.trigger });
        return { status: calls.length === 1 ? "requires_action" : "idle" };
      });
      let racedPeeks = 0;
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        // The first peek after the turn parks reads durable state before the
        // decision commits, then the decision commits and its signal reaches
        // the workflow before this peek's result does: the interleaving that
        // left a production approval waiting forever.
        peekSessionWork: async () => {
          const observed = await admission.activities.peekSessionWork();
          if (observed.kind === "approval-wait" && racedPeeks === 0) {
            racedPeeks += 1;
            admission.approve("approval-event");
            await client.workflow
              .getHandle(workflowId)
              .signal("approvalDecision", "approval-event");
            // Let the workflow handle the signal before this result arrives.
            await Bun.sleep(1_000);
          }
          return observed;
        },
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
      });
      const run = worker.run();
      try {
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [
            {
              ...scope,
              sessionId: crypto.randomUUID(),
              initialEventId: "event-1",
            },
          ],
        });
        // No other wake arrives: the decision's own signal must resume it.
        await resultWithin(handle, staleWaitFailFastMs);
        expect(racedPeeks).toBe(1);
        expect(calls).toEqual([
          { trigger: { kind: "next" } },
          { trigger: { kind: "approval", triggerEventId: "approval-event" } },
        ]);
        // The Postgres orchestrator keeps no workflow history to inspect or replay.
        if (backend === "temporal") {
          const history = await handle.fetchHistory();
          const events = history.events ?? [];
          const eventId = (event: (typeof events)[number]) => Number(event.eventId);
          const scheduled = events.filter((event) => event.activityTaskScheduledEventAttributes);
          const firstTurn = scheduled.find(
            (event) =>
              event.activityTaskScheduledEventAttributes?.activityType?.name === "runAgentTurn",
          );
          // The peek that parked the turn is the first one scheduled after it.
          const parkingPeek = scheduled.find(
            (event) =>
              eventId(event) > eventId(firstTurn!) &&
              event.activityTaskScheduledEventAttributes?.activityType?.name === "peekSessionWork",
          );
          const parkingPeekCompleted = events.find(
            (event) =>
              Number(event.activityTaskCompletedEventAttributes?.scheduledEventId ?? -1) ===
              eventId(parkingPeek!),
          );
          const signal = events.find(
            (event) =>
              event.workflowExecutionSignaledEventAttributes?.signalName === "approvalDecision",
          );
          // The signal really reached the workflow before the stale peek result.
          expect(eventId(signal!)).toBeLessThan(eventId(parkingPeekCompleted!));
          expect(patchIds(history)).toContain("session-approval-wait-pre-peek-baseline-v1");
          await Worker.runReplayHistory(
            { workflowsPath: workflowDefinitionsPath },
            history,
            workflowId,
          );
        }
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "a Pause accepted while a capacity-wait peek is in flight ends the wait at once",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `session-${sessionId}`;
      const client = sessionClient(connection);
      const attemptId = crypto.randomUUID();
      // The provider's reset is far away: only the interruption can end it.
      const waiter = {
        waiterId: crypto.randomUUID(),
        generation: 1,
        nextCheckAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        wakeRevision: 1,
      };
      let phase: "capacity" | "interrupted" | "paused" = "capacity";
      let racedPeeks = 0;
      const settlements: unknown[] = [];
      const reconciliations: unknown[] = [];
      const worker = await testWorker(nativeConnection, taskQueue, {
        // The peek reads the durable waiter, then a Pause commits and its
        // signal reaches the workflow before this stale result does.
        peekSessionWork: async () => {
          if (phase === "capacity") {
            if (racedPeeks === 0) {
              racedPeeks += 1;
              phase = "interrupted";
              await client.workflow.getHandle(workflowId).signal("sessionControl");
              await Bun.sleep(1_000);
            }
            return { kind: "capacity-wait", ref: waiter } as const;
          }
          if (phase === "interrupted") {
            return { kind: "interruption-pending", attemptId } as const;
          }
          return { kind: "idle" } as const;
        },
        settleSessionInterruptions: async (settlement: unknown) => {
          settlements.push(settlement);
          phase = "paused";
          return { action: "paused" as const };
        },
        reconcileCodexCapacityWait: async (reconciliation: unknown) => {
          reconciliations.push(reconciliation);
          return { action: "stale" };
        },
        runAgentTurn: async () => {
          throw new Error("a paused capacity wait must not dispatch a turn");
        },
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
      });
      const run = worker.run();
      try {
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...scope, sessionId, ...noCapacityWakeJitter }],
        });
        await resultWithin(handle, staleWaitFailFastMs);
        expect(racedPeeks).toBe(1);
        expect(settlements).toHaveLength(1);
        expect(reconciliations).toHaveLength(0);
        // The Postgres orchestrator keeps no workflow history to inspect or replay.
        if (backend === "temporal") {
          const history = await handle.fetchHistory();
          expect(patchIds(history)).toContain("session-capacity-wait-pre-peek-baseline-v1");
          await Worker.runReplayHistory(
            { workflowsPath: workflowDefinitionsPath },
            history,
            workflowId,
          );
        }
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "a message accepted while a recovery-backoff peek is in flight ends the backoff at once",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const workflowId = `wf-${crypto.randomUUID()}`;
      const client = sessionClient(connection);
      let phase: "backoff" | "runnable" | "done" = "backoff";
      let racedPeeks = 0;
      const turns: string[] = [];
      const worker = await testWorker(nativeConnection, taskQueue, {
        // The peek sees the recovering turn's backoff and no newer message;
        // the person's message then commits and signals before it returns.
        peekSessionWork: async () => {
          if (phase === "backoff") {
            racedPeeks += 1;
            phase = "runnable";
            await client.workflow.getHandle(workflowId).signal("userMessage", "event-2");
            await Bun.sleep(1_000);
            return {
              kind: "admission-blocked",
              reason: "recovery_backoff",
              ref: {
                version: 1,
                notBefore: new Date(Date.now() + 10 * 60_000).toISOString(),
                afterSequence: 1,
              },
            } as const;
          }
          if (phase === "runnable") return { kind: "runnable" } as const;
          return { kind: "idle" } as const;
        },
        runAgentTurn: async (input: { attemptId: string }) => {
          turns.push(input.attemptId);
          phase = "done";
          return { status: "idle" as const, turnId: "recovered-turn", attemptId: input.attemptId };
        },
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({ action: "continue" as const }),
      });
      const run = worker.run();
      try {
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...scope, sessionId: crypto.randomUUID() }],
        });
        await resultWithin(handle, staleWaitFailFastMs);
        expect(racedPeeks).toBe(1);
        expect(turns).toHaveLength(1);
        // The Postgres orchestrator keeps no workflow history to inspect or replay.
        if (backend === "temporal") {
          const history = await handle.fetchHistory();
          expect(patchIds(history)).toContain("session-recovery-backoff-pre-peek-baseline-v1");
          await Worker.runReplayHistory(
            { workflowsPath: workflowDefinitionsPath },
            history,
            workflowId,
          );
        }
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "backs off and reclaims the same turn when failure happens before attempt claim",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const turn = queuedTurn("event-1");
      const attempts: string[] = [];
      const failures: Array<{ attemptId: string; retryDelayMs?: number }> = [];
      let admission!: ReturnType<typeof createTurnAdmission>;
      admission = createTurnAdmission([turn], async (input) => {
        attempts.push(input.attemptId);
        if (attempts.length === 1) {
          admission.recover();
          throw new Error("synthetic pre-claim persistence failure");
        }
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async (input: { attemptId: string; retryDelayMs?: number }) => {
          failures.push(input);
          return { action: "unclaimed" as const };
        },
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const startedAt = Date.now();
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `wf-${crypto.randomUUID()}`,
          args: [
            {
              ...scope,
              sessionId: crypto.randomUUID(),
              initialEventId: "event-1",
            },
          ],
        });
        await handle.result();

        expect(attempts).toHaveLength(2);
        expect(attempts[1]).not.toBe(attempts[0]);
        expect(failures).toHaveLength(1);
        expect(failures[0]).toMatchObject({
          attemptId: attempts[0],
          retryDelayMs: 1_000,
        });
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "durable preclaim block closes without retry timers, idle settlement, or another turn dispatch",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const fence = { lastSequence: 8, controlVersion: 2 };
      let blocked = false;
      let attempts = 0;
      let idleSettlements = 0;
      const detail = {
        disposition: "blocked",
        code: "db_failure",
        reason: "database_claim_rejected",
        sqlState: "42501",
        retryPolicy: "explicit_recheck",
      };
      const admission = createTurnAdmission([queuedTurn("event-1")], async () => {
        attempts += 1;
        throw ApplicationFailure.create({
          message: PRE_CLAIM_FAILURE_MESSAGE,
          type: PRE_CLAIM_FAILURE_TYPE,
          nonRetryable: true,
          details: [detail],
        });
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        peekSessionWork: async () =>
          blocked
            ? { kind: "admission-blocked" as const }
            : { kind: "runnable" as const, admissionFence: fence },
        markSessionIdle: async () => {
          idleSettlements += 1;
        },
        failSessionAttempt: async (input: {
          preClaimFailure?: unknown;
          admissionFence?: unknown;
        }) => {
          expect(input.preClaimFailure).toEqual(detail);
          expect(input.admissionFence).toEqual(fence);
          blocked = true;
          return { action: "blocked" as const };
        },
        settleSessionInterruptions: async () => ({ action: "continue" as const }),
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `wf-${crypto.randomUUID()}`,
          args: [{ ...scope, sessionId: crypto.randomUUID(), initialEventId: "event-1" }],
        });
        await handle.result();
        expect(attempts).toBe(1);
        expect(idleSettlements).toBe(0);
        // The Postgres orchestrator keeps no workflow history to inspect or replay.
        if (backend === "temporal") {
          const history = await handle.fetchHistory();
          expect(history.events?.filter((event) => event.timerStartedEventAttributes)).toHaveLength(
            0,
          );
        }
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "a claim refused while authenticating its connection (28P01) retries and answers the message",
    async () => {
      // Fault-injection finding 2: the turn activity's real pre-claim
      // classification of a claim refused at login. Before the fix it was a
      // durable explicit-recheck block, so the accepted message stayed
      // unanswered until someone acted.
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const attempts: string[] = [];
      const dispositions: unknown[] = [];
      let blocked = false;
      let admission!: ReturnType<typeof createTurnAdmission>;
      admission = createTurnAdmission([queuedTurn("event-1")], async (input) => {
        attempts.push(input.attemptId);
        if (attempts.length === 1) {
          admission.recover();
          throw preClaimAdmissionFailure(
            new SessionEventPersistenceError(
              {
                code: "db_failure",
                sqlState: "28P01",
                stage: "session_attempts.claim",
                eventTypes: ["session.turn.attempt_claimed"],
                correlationId: "corr-claim-auth-rotation",
                attempts: 1,
                retryOutcome: "not_retryable",
                database: {},
              },
              Object.assign(new Error("password authentication failed"), {
                name: "PostgresError",
                code: "28P01",
              }),
            ),
          );
        }
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        peekSessionWork: async () =>
          blocked ? { kind: "admission-blocked" as const } : admission.activities.peekSessionWork(),
        markSessionIdle: async () => undefined,
        // Mirrors the real settlement: a blocked pre-claim failure parks the
        // session behind an explicit recheck; a retryable one leaves the turn
        // queued for the workflow's backoff.
        failSessionAttempt: async (input: { preClaimFailure?: { disposition?: unknown } }) => {
          dispositions.push(input.preClaimFailure?.disposition);
          if (input.preClaimFailure?.disposition === "blocked") {
            blocked = true;
            return { action: "blocked" as const };
          }
          return { action: "unclaimed" as const };
        },
        settleSessionInterruptions: async () => ({ action: "continue" as const }),
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `wf-${crypto.randomUUID()}`,
          args: [{ ...scope, sessionId: crypto.randomUUID(), initialEventId: "event-1" }],
        });
        await handle.result();
        expect(dispositions).toEqual(["retryable"]);
        expect(attempts).toHaveLength(2);
        expect(attempts[1]).not.toBe(attempts[0]);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "a claim refused for one pending update drops it and claims the rest",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const refusedUpdate = { id: crypto.randomUUID(), kind: "child_terminal_result" };
      const attempts: string[] = [];
      const settled: unknown[] = [];
      let admission!: ReturnType<typeof createTurnAdmission>;
      admission = createTurnAdmission([queuedTurn("event-1")], async (input) => {
        attempts.push(input.attemptId);
        if (attempts.length === 1) {
          admission.recover();
          throw preClaimAdmissionFailure(
            namingRefusedUpdate(refusedUpdate, new TypeError("unreadable update")),
          );
        }
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async (input: { preClaimFailure?: unknown }) => {
          settled.push(input.preClaimFailure);
          return { action: "stale" as const };
        },
        settleSessionInterruptions: async () => ({ action: "continue" as const }),
      });
      const run = worker.run();
      try {
        const handle = await sessionClient(connection).workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `wf-${crypto.randomUUID()}`,
          args: [{ ...workflowScope(), sessionId: crypto.randomUUID(), initialEventId: "event-1" }],
        });
        await handle.result();
        expect(settled).toEqual([
          {
            disposition: "permanent",
            code: "claim_invariant",
            errorClass: "TypeError",
            refusedUpdate,
          },
        ]);
        expect(attempts).toHaveLength(2);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "definitively deleted sessions close without idle settlement or an observer timer",
    async () => {
      const taskQueue = `deleted-session-${crypto.randomUUID()}`;
      const workflowId = `wf-${crypto.randomUUID()}`;
      let peeks = 0;
      let settlements = 0;
      const worker = await testWorker(nativeConnection, taskQueue, {
        peekSessionWork: async (input: { includeDeletion?: boolean }) => {
          expect(input.includeDeletion).toBe(true);
          peeks += 1;
          return { kind: "deleted" };
        },
        markSessionIdle: async () => {
          settlements += 1;
        },
        maybeContinueGoal: async () => {
          throw new Error("Deleted session continued its goal");
        },
        runAgentTurn: async () => {
          throw new Error("Deleted session dispatched a turn");
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...workflowScope(), sessionId: crypto.randomUUID() }],
        });
        await handle.result();
        expect(peeks).toBe(1);
        expect(settlements).toBe(0);
        // The Postgres orchestrator keeps no workflow history to inspect or replay.
        if (backend === "temporal") {
          const history = await handle.fetchHistory();
          expect(history.events?.some((event) => !!event.timerStartedEventAttributes)).toBe(false);
          expect(patchIds(history)).toContain("session-close-deleted-v1");
          await Worker.runReplayHistory(
            { workflowsPath: workflowDefinitionsPath },
            history,
            workflowId,
          );
        }
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test.each([
    "deleted",
    "read-only",
    "attempt recovery exceeded",
    "read-only at the cancellation receipt",
  ] as const)(
    "a signal that arrives while a run is closing makes it look again: %s",
    async (closing) => {
      const taskQueue = `closing-session-${crypto.randomUUID()}`;
      const workflowId = `wf-${crypto.randomUUID()}`;
      const client = sessionClient(connection);
      const turn = queuedTurn("event-1");
      const queuedTurns: WorkflowTestTurn[] = [];
      const ran: string[] = [];
      let closings = 0;
      // The answer that ends the run is already decided when the work and its
      // only wake arrive.
      const workArrives = async () => {
        closings += 1;
        queuedTurns.push(turn);
        await client.workflow.getHandle(workflowId).signal("userMessage", turn.triggerEventId);
      };
      const admission = createTurnAdmission(queuedTurns, async (_input, claimed) => {
        ran.push(claimed.triggerEventId);
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        peekSessionWork: async () => {
          if (closings > 0) return await admission.activities.peekSessionWork();
          if (closing === "deleted" || closing === "read-only") {
            await workArrives();
            return { kind: closing };
          }
          if (closing === "read-only at the cancellation receipt") {
            return { kind: "cancellation-wait", attemptId: crypto.randomUUID() };
          }
          return {
            kind: "attempt-owned",
            turnId: crypto.randomUUID(),
            attemptId: crypto.randomUUID(),
            executionGeneration: 1,
            ownerActivityState: "settled",
            activityRef: { workflowId, workflowRunId: crypto.randomUUID(), activityId: "1" },
          };
        },
        reconcileSettledSessionAttempt: async () => {
          await workArrives();
          return { action: "exceeded" };
        },
        reconcileSessionAttemptQuiescence: async () => {
          await workArrives();
          throw ApplicationFailure.nonRetryable("archived", SESSION_READ_ONLY_FAILURE_TYPE);
        },
        markSessionIdle: async () => undefined,
        settleSessionInterruptions: async () => ({ action: "stale" as const }),
      });
      const run = worker.run();
      try {
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...workflowScope(), sessionId: crypto.randomUUID() }],
        });
        await handle.result();
        expect(closings).toBe(1);
        expect(ran).toEqual([turn.triggerEventId]);
        // The Postgres orchestrator keeps no workflow history to replay.
        if (backend === "temporal") {
          await Worker.runReplayHistory(
            { workflowsPath: workflowDefinitionsPath },
            await handle.fetchHistory(),
            workflowId,
          );
        }
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "safe control observations wait without settlement and re-read after a wake with replay-safe history",
    async () => {
      for (const kind of ["unavailable", "attempt-owned"] as const) {
        const taskQueue = `workflow-test-${crypto.randomUUID()}`;
        const scope = workflowScope();
        const workflowId = `wf-${crypto.randomUUID()}`;
        let restored = false;
        let peeks = 0;
        const peekedAt: number[] = [];
        let dispatched = 0;
        let idle = 0;
        const worker = await testWorker(nativeConnection, taskQueue, {
          peekSessionWork: async (input: { observerAccountId?: string }) => {
            expect(input.observerAccountId).toBe(scope.accountId);
            peeks += 1;
            peekedAt.push(Date.now());
            if (restored) return { kind: "admission-blocked" as const };
            return kind === "unavailable"
              ? { kind }
              : {
                  kind,
                  turnId: "owned-turn",
                  attemptId: "owned-attempt",
                  executionGeneration: 1,
                  activityRef: {
                    workflowId,
                    workflowRunId: "owner-run",
                    activityId: "owner-activity",
                    quiesced: false,
                  },
                  ownerActivityState: "pending" as const,
                };
          },
          runAgentTurn: async () => {
            dispatched += 1;
            throw new Error("Observer dispatched a successor");
          },
          markSessionIdle: async () => {
            idle += 1;
          },
        });
        const run = worker.run();
        try {
          const client = sessionClient(connection);
          const handle = await client.workflow.start("sessionWorkflow", {
            taskQueue,
            workflowId,
            args: [{ ...scope, sessionId: crypto.randomUUID() }],
          });
          if (backend === "temporal") {
            await waitFor(async () => {
              const history = await handle.fetchHistory();
              return history.events?.some((event) => !!event.timerStartedEventAttributes) ?? false;
            });
            const waitingHistory = await handle.fetchHistory();
            const timer = waitingHistory.events?.find(
              (event) => event.timerStartedEventAttributes,
            )?.timerStartedEventAttributes;
            expect(Number(timer?.startToFireTimeout?.seconds)).toBe(30);
          } else {
            // The loop is in its 30-second observer wait: nothing else may
            // peek, dispatch or settle idle meanwhile.
            await waitFor(() => peeks === 1);
            await Bun.sleep(1_000);
          }
          expect(peeks).toBe(1);
          expect(dispatched).toBe(0);
          expect(idle).toBe(0);
          restored = true;
          // No restoration wake is guaranteed. Prove the unavailable observer
          // refreshes on its timer; the owned path separately proves signal wake.
          if (kind === "attempt-owned") await handle.signal("queueChanged");
          await handle.result();
          expect(peeks).toBe(2);
          expect(dispatched).toBe(0);
          expect(idle).toBe(0);
          // Without a wake the observer re-reads only when its bounded wait ends.
          if (kind === "unavailable") {
            expect(peekedAt[1]! - peekedAt[0]!).toBeGreaterThanOrEqual(29_000);
          }
          if (backend === "temporal") {
            await Worker.runReplayHistory(
              { workflowsPath: workflowDefinitionsPath },
              await handle.fetchHistory(),
              workflowId,
            );
          }
        } finally {
          worker.shutdown();
          await run;
        }
      }
    },
    quiescenceReceiptTestTimeoutMs,
  );

  test(
    "settled-current-owner recovery survives continue-as-new with the original owner run and one same-turn successor",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID(),
        workflowId = `session-${sessionId}`,
        turnId = crypto.randomUUID();
      let phase: "initial" | "owned" | "recovering" | "done" = "initial";
      let ownerRunId: string | undefined, ownerAttemptId: string | undefined;
      const reconciliations: any[] = [],
        attempts: any[] = [];
      const worker = await testWorker(nativeConnection, taskQueue, {
        peekSessionWork: async () =>
          phase === "owned"
            ? {
                kind: "attempt-owned",
                turnId,
                attemptId: ownerAttemptId!,
                executionGeneration: 4,
                activityRef: {
                  workflowId,
                  workflowRunId: ownerRunId!,
                  activityId: "original-activity",
                  quiesced: false,
                },
                ownerActivityState: "settled",
              }
            : phase === "done"
              ? { kind: "idle" }
              : { kind: "runnable" },
        runAgentTurn: async (input: any) => {
          attempts.push(input);
          if (phase === "initial") {
            ownerRunId = currentActivityContext()?.info.workflowExecution.runId;
            ownerAttemptId = input.attemptId;
            phase = "owned";
          } else {
            expect(phase).toBe("recovering");
            expect(input.attemptId).not.toBe(ownerAttemptId);
            expect(input.trigger).toEqual({ kind: "next" });
            phase = "done";
          }
          return { status: "idle", turnId, attemptId: input.attemptId };
        },
        reconcileSettledSessionAttempt: async (input: any) => {
          reconciliations.push(input);
          expect(input).toEqual({
            ...scope,
            sessionId,
            turnId,
            attemptId: ownerAttemptId,
            executionGeneration: 4,
            workflowId,
            workflowRunId: ownerRunId,
            activityId: "original-activity",
          });
          // Temporal reconciles in the continued run; the Postgres loop has no runs.
          if (backend === "temporal") {
            expect(currentActivityContext()?.info.workflowExecution.runId).not.toBe(ownerRunId);
          }
          phase = "recovering";
          return { action: "recovering" };
        },
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => {
          throw new Error("Settled proof cannot fabricate a failure/heartbeat");
        },
        settleSessionInterruptions: async () => ({ action: "continue" }),
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...scope, sessionId, initialEventId: "original-trigger", maxTurnsPerRun: 1 }],
        });
        await handle.result();
        expect(attempts).toHaveLength(2);
        expect(reconciliations).toHaveLength(1);
        // Temporal history: the continue-as-new chain and its patch markers.
        if (backend !== "temporal") return;
        const first = await client.workflow.getHandle(workflowId, ownerRunId!).fetchHistory();
        const boundary = first.events?.find(
          (event) => !!event.workflowExecutionContinuedAsNewEventAttributes,
        );
        expect(decodeContinuedInput(boundary)).toEqual({ ...scope, sessionId, maxTurnsPerRun: 1 });
        expect(patchIds(first)).not.toContain("session-settled-owner-recovery-v1");
        const secondRun =
          boundary?.workflowExecutionContinuedAsNewEventAttributes?.newExecutionRunId;
        if (!secondRun) throw new Error("Missing continue-as-new successor run");
        const second = await client.workflow.getHandle(workflowId, secondRun).fetchHistory();
        expect(patchIds(second)).toContain("session-settled-owner-recovery-v1");
        const thirdRun = second.events?.find(
          (event) => !!event.workflowExecutionContinuedAsNewEventAttributes,
        )?.workflowExecutionContinuedAsNewEventAttributes?.newExecutionRunId;
        if (!thirdRun) throw new Error("Missing ownerless final run");
        const third = await client.workflow.getHandle(workflowId, thirdRun).fetchHistory();
        for (const history of [first, second, third])
          await Worker.runReplayHistory(
            { workflowsPath: workflowDefinitionsPath },
            history,
            workflowId,
          );
      } finally {
        worker.shutdown();
        await run;
      }
    },
    continueAsNewTestTimeoutMs,
  );

  test.each(["pending-inspection", "unknown-inspection", "pending-writers"] as const)(
    "%s settled-owner observation holds with the bounded timer and no successor",
    async (state) => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope(),
        workflowId = `wf-${crypto.randomUUID()}`;
      let restored = false,
        closes = 0,
        dispatches = 0,
        peeks = 0;
      const worker = await testWorker(nativeConnection, taskQueue, {
        peekSessionWork: async () => {
          peeks += 1;
          return restored
            ? { kind: "admission-blocked" }
            : {
                kind: "attempt-owned",
                turnId: "turn",
                attemptId: "owner",
                executionGeneration: 4,
                activityRef: {
                  workflowId,
                  workflowRunId: "old-run",
                  activityId: "old-activity",
                  quiesced: false,
                },
                ownerActivityState:
                  state === "pending-writers"
                    ? "settled"
                    : state === "pending-inspection"
                      ? "pending"
                      : "unknown",
              };
        },
        reconcileSettledSessionAttempt: async () => {
          closes += 1;
          return { action: "pending" };
        },
        runAgentTurn: async () => {
          dispatches += 1;
          throw new Error("Writer/pending hold admitted successor");
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...scope, sessionId: crypto.randomUUID() }],
        });
        if (backend === "temporal") {
          await waitFor(
            async () =>
              (await handle.fetchHistory()).events?.some(
                (event) => !!event.timerStartedEventAttributes,
              ) ?? false,
          );
          const history = await handle.fetchHistory();
          const timer = history.events?.find(
            (event) => event.timerStartedEventAttributes,
          )?.timerStartedEventAttributes;
          expect(Number(timer?.startToFireTimeout?.seconds)).toBe(30);
        } else {
          // The loop is in its 30-second hold after the one observation.
          await waitFor(() => peeks === 1 && closes === (state === "pending-writers" ? 1 : 0));
          await Bun.sleep(1_000);
          expect(peeks).toBe(1);
        }
        expect(dispatches).toBe(0);
        expect(closes).toBe(state === "pending-writers" ? 1 : 0);
        restored = true;
        await handle.signal("queueChanged");
        await handle.result();
        expect(dispatches).toBe(0);
        if (backend !== "temporal") return;
        await Worker.runReplayHistory(
          { workflowsPath: workflowDefinitionsPath },
          await handle.fetchHistory(),
          workflowId,
        );
      } finally {
        worker.shutdown();
        await run;
      }
    },
    quiescenceReceiptTestTimeoutMs,
  );

  test(
    "backs off and reclaims the same turn after post-claim database failure",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const turn = queuedTurn("event-1");
      const attempts: string[] = [];
      const failures: Array<{
        attemptId: string;
        retryDelayMs?: number;
        postClaimDatabaseRecovery?: unknown;
      }> = [];
      let admission!: ReturnType<typeof createTurnAdmission>;
      admission = createTurnAdmission([turn], async (input, currentTurn) => {
        attempts.push(input.attemptId);
        if (attempts.length === 1) {
          throw ApplicationFailure.create({
            message: POST_CLAIM_DATABASE_RECOVERY_FAILURE_MESSAGE,
            type: POST_CLAIM_DATABASE_RECOVERY_FAILURE_TYPE,
            nonRetryable: true,
            details: [
              {
                turnId: currentTurn.id,
                triggerEventId: currentTurn.triggerEventId,
                executionGeneration: 1,
                code: "db_failure",
                providerFailureCode: "mcp_transport_unavailable",
                providerRecoveryCount: 2,
              },
            ],
          });
        }
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async (input: (typeof failures)[number]) => {
          failures.push(input);
          if (input.postClaimDatabaseRecovery) {
            admission.recover();
            return { action: "recovering" as const };
          }
          return { action: "failed" as const };
        },
        settleSessionInterruptions: async () => ({ action: "continue" as const }),
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const startedAt = Date.now();
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `wf-${crypto.randomUUID()}`,
          args: [
            {
              ...scope,
              sessionId: crypto.randomUUID(),
              initialEventId: "event-1",
            },
          ],
        });
        await handle.result();

        expect(attempts).toHaveLength(2);
        expect(attempts[1]).not.toBe(attempts[0]);
        expect(failures).toHaveLength(1);
        expect(failures[0]).toMatchObject({
          attemptId: attempts[0],
          retryDelayMs: 1_000,
          postClaimDatabaseRecovery: {
            turnId: turn.id,
            triggerEventId: turn.triggerEventId,
            executionGeneration: 1,
            code: "db_failure",
            providerFailureCode: "mcp_transport_unavailable",
            providerRecoveryCount: 2,
          },
        });
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "does not continue an active goal after terminal failure truth already committed",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      let attempts = 0;
      let failureSettlements = 0;
      let goalChecks = 0;
      const admission = createTurnAdmission([queuedTurn("event-1")], async () => {
        attempts += 1;
        throw new Error("response lost after terminal failure settlement");
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => {
          failureSettlements += 1;
          return { action: "terminal" as const };
        },
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
        maybeContinueGoal: async () => {
          goalChecks += 1;
          return { action: "continue" as const };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `wf-${crypto.randomUUID()}`,
          args: [
            {
              ...scope,
              sessionId: crypto.randomUUID(),
              initialEventId: "event-1",
            },
          ],
        });
        await handle.result();

        expect(attempts).toBe(1);
        expect(failureSettlements).toBe(1);
        expect(goalChecks).toBe(0);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "automatically re-dispatches the same turn after recoverable first-party MCP setup loss",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const turn = queuedTurn("event-1");
      const runs: Array<{ turn: WorkflowTestTurn; attemptId: string }> = [];
      const goalChecksAtRunCount: number[] = [];
      const failures: unknown[] = [];
      const delayMs = 100;
      let firstRecoveryReturnedAt = 0;
      let secondAttemptStartedAt = 0;
      const admission = createTurnAdmission([turn], async (input, admittedTurn) => {
        runs.push({ turn: admittedTurn, attemptId: input.attemptId });
        if (runs.length === 1) {
          firstRecoveryReturnedAt = Date.now();
          return { status: "recovering", continueDelayMs: delayMs };
        }
        secondAttemptStartedAt = Date.now();
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async (input: unknown) => {
          failures.push(input);
        },
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
        maybeContinueGoal: async () => {
          goalChecksAtRunCount.push(runs.length);
          return { action: "none" as const };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `wf-${crypto.randomUUID()}`,
          args: [{ ...scope, sessionId, initialEventId: turn.triggerEventId }],
        });
        await handle.result();

        expect(runs.map((entry) => entry.turn)).toEqual([turn, turn]);
        expect(runs[0]?.attemptId).not.toBe(runs[1]?.attemptId);
        expect(secondAttemptStartedAt - firstRecoveryReturnedAt).toBeGreaterThanOrEqual(
          delayMs - 25,
        );
        expect(goalChecksAtRunCount).toEqual([2]);
        expect(failures).toHaveLength(0);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "parks a rotation recovery until the exact sandbox lifecycle wake arrives",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const turn = queuedTurn("event-rotation-wait");
      const runs: string[] = [];
      let lifecyclePending = true;
      let lifecycleWaitPeeks = 0;
      const lifecycleRef = {
        version: 1 as const,
        sandboxGroupId: crypto.randomUUID(),
        leaseEpoch: 7,
        reason: "rotation_in_progress" as const,
      };
      const admission = createTurnAdmission([turn], async () => {
        runs.push(crypto.randomUUID());
        return { status: runs.length === 1 ? "recovering" : "idle" };
      });
      const basePeek = admission.activities.peekSessionWork;
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        peekSessionWork: async () => {
          if (runs.length === 1 && lifecyclePending) {
            lifecycleWaitPeeks += 1;
            return { kind: "sandbox-lifecycle-wait", ref: lifecycleRef } as const;
          }
          return await basePeek();
        },
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => {
          throw new Error("rotation lifecycle wait failed the session");
        },
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `wf-${crypto.randomUUID()}`,
          args: [{ ...scope, sessionId, initialEventId: turn.triggerEventId }],
        });
        await waitFor(() => runs.length === 1);
        await waitFor(() => lifecycleWaitPeeks > 0);
        expect(runs).toHaveLength(1);

        lifecyclePending = false;
        await handle.signal("queueChanged");
        await handle.result();

        expect(runs).toHaveLength(2);
        expect(lifecycleWaitPeeks).toBeGreaterThan(0);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "re-dispatches the same recovering inference instead of failing the session",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const turn = queuedTurn("event-1");
      const queuedTurns = [turn];
      const runs: Array<{
        trigger: { kind: string; triggerEventId?: string };
      }> = [];
      const failures: unknown[] = [];
      const admission = createTurnAdmission(queuedTurns, async (input) => {
        runs.push(input as (typeof runs)[number]);
        return { status: runs.length === 1 ? "recovering" : "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async (input: unknown) => {
          failures.push(input);
        },
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `wf-${crypto.randomUUID()}`,
          args: [
            {
              ...scope,
              sessionId: crypto.randomUUID(),
              initialEventId: "event-1",
            },
          ],
        });
        await handle.result();
        expect(runs).toHaveLength(2);
        expect(runs.map((attempt) => attempt.trigger)).toEqual([
          { kind: "next" },
          { kind: "next" },
        ]);
        expect(failures).toHaveLength(0);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "an attempt that returns without settling its turn is recovered as returned, with its exit",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const workflowId = `wf-${crypto.randomUUID()}`;
      const attempts: string[] = [];
      const recoveries: unknown[] = [];
      const admission = createTurnAdmission([queuedTurn("event-1")], async (input) => {
        attempts.push(input.attemptId);
        return attempts.length === 1
          ? {
              status: "cancelled",
              attemptId: input.attemptId,
              exitReason: "capacity_wait_lease_lost",
            }
          : { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({ action: "continue" as const }),
        recoverDispatch: async (input: unknown) => {
          recoveries.push(input);
          admission.recover();
          return { action: "recovering", turnId: "turn-1", redispatches: 1 };
        },
      });
      const run = worker.run();
      try {
        const handle = await sessionClient(connection).workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...workflowScope(), sessionId: crypto.randomUUID() }],
        });
        await handle.result();
        expect(attempts).toHaveLength(2);
        expect(recoveries).toEqual([
          expect.objectContaining({
            attemptId: attempts[0],
            returned: { exitReason: "capacity_wait_lease_lost" },
          }),
        ]);
        // The Postgres orchestrator keeps no workflow history to inspect or replay.
        if (backend === "temporal") {
          await Worker.runReplayHistory(
            { workflowsPath: workflowDefinitionsPath },
            await handle.fetchHistory(),
            workflowId,
          );
        }
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "re-dispatches a synthesized goal turn whose worker died instead of duplicating it",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const goalTurn = queuedTurn("goal-event-1");
      const queuedTurns = [queuedTurn("event-1")];
      const runs: Array<{
        attemptId: string;
        trigger: { kind: string };
        triggerEventId: string;
      }> = [];
      const recoveries: Array<{
        attemptId: string;
        timeoutType: string;
      }> = [];
      const failures: unknown[] = [];
      let goalMaterializations = 0;
      const admission = createTurnAdmission(queuedTurns, async (input, turn) => {
        runs.push({
          ...(input as Omit<(typeof runs)[number], "triggerEventId">),
          triggerEventId: turn.triggerEventId,
        });
        if (turn.triggerEventId === goalTurn.triggerEventId && runs.length === 2) {
          return await hangWithoutHeartbeating();
        }
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        maybeContinueGoal: async () => {
          if (goalMaterializations === 0) {
            goalMaterializations += 1;
            queuedTurns.push(goalTurn);
            return { action: "continue" as const };
          }
          return { action: "none" as const };
        },
        recoverDispatch: async (input: { attemptId: string; timeoutType: string }) => {
          recoveries.push(input);
          admission.recover();
          return { action: "recovering", turnId: goalTurn.id, redispatches: 1 };
        },
        failSessionAttempt: async (input: unknown) => {
          failures.push(input);
        },
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `wf-${crypto.randomUUID()}`,
          args: [
            {
              ...scope,
              sessionId: crypto.randomUUID(),
              initialEventId: "event-1",
            },
          ],
        });
        await handle.result();
        expect(runs).toHaveLength(3);
        expect(runs.map((attempt) => attempt.triggerEventId)).toEqual([
          "event-1",
          "goal-event-1",
          "goal-event-1",
        ]);
        expect(runs.map((attempt) => attempt.trigger)).toEqual([
          { kind: "next" },
          { kind: "next" },
          { kind: "next" },
        ]);
        expect(recoveries).toEqual([
          expect.objectContaining({
            attemptId: runs[1]!.attemptId,
            timeoutType: "HEARTBEAT",
          }),
        ]);
        expect(goalMaterializations).toBe(1);
        expect(failures).toHaveLength(0);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    workerDeathTestTimeoutMs,
  );

  test(
    "stops after atomic worker-death settlement exceeds the re-dispatch ceiling",
    async () => {
      // The counter mechanics and atomic terminal write are proven against the
      // real recoverTurnAfterWorkerDeath activity in worker-activity.integration.ts;
      // this proves the workflow honors that already-durable "exceeded" winner
      // on a real heartbeat-timeout failure without a second failSession write.
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const turn = queuedTurn("event-1");
      const queuedTurns = [turn];
      const runs: unknown[] = [];
      const recoveries: Array<{ attemptId: string; timeoutType: string }> = [];
      const failures: Array<{ error?: string }> = [];
      const admission = createTurnAdmission(queuedTurns, async (input) => {
        runs.push(input);
        return await hangWithoutHeartbeating();
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        recoverDispatch: async (input: { attemptId: string; timeoutType: string }) => {
          recoveries.push(input);
          return { action: "exceeded", turnId: turn.id, redispatches: 3 };
        },
        failSessionAttempt: async (input: { error?: string }) => {
          failures.push(input);
        },
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `wf-${crypto.randomUUID()}`,
          args: [
            {
              ...scope,
              sessionId: crypto.randomUUID(),
              initialEventId: "event-1",
            },
          ],
        });
        await handle.result();
        expect(runs).toHaveLength(1);
        expect(recoveries).toEqual([
          expect.objectContaining({
            timeoutType: "HEARTBEAT",
          }),
        ]);
        // The worker-death activity has already atomically failed the exact
        // turn/session and appended terminal events. The workflow must not run
        // a second split failSession settlement after that durable winner.
        expect(failures).toHaveLength(0);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    workerDeathTestTimeoutMs,
  );

  test(
    "idle Pause is already durable and never invents an attempt interruption",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const idleMarks: unknown[] = [];
      const controls: unknown[] = [];
      const worker = await testWorker(nativeConnection, taskQueue, {
        peekSessionWork: async () => ({ kind: "idle" as const }),
        markSessionIdle: async (input: unknown) => {
          idleMarks.push(input);
        },
        runAgentTurn: async () => ({ status: "idle" }),
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async (input: unknown) => {
          controls.push(input);
          return { action: "continue" as const };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const sessionId = crypto.randomUUID();
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `wf-${crypto.randomUUID()}`,
          args: [{ ...scope, sessionId }],
        });
        await handle.signal("sessionControl", "control-event");
        await handle.result();
        expect(idleMarks.length).toBeGreaterThanOrEqual(1);
        expect(
          idleMarks.every(
            (mark) =>
              JSON.stringify(mark) ===
              JSON.stringify({ workspaceId: scope.workspaceId, sessionId }),
          ),
        ).toBe(true);
        expect(controls).toHaveLength(0);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    postHeartbeatIdlePauseTestTimeoutMs,
  );

  test(
    "a stale sessionControl wake cannot cancel an unrelated live turn",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      let runStarted = false;
      let runCompleted = false;
      let cancellationObserved = false;
      let settlementCalls = 0;
      let releaseTurn!: () => void;
      const released = new Promise<void>((resolve) => {
        releaseTurn = resolve;
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        peekSessionWork: async () =>
          runStarted ? ({ kind: "idle" } as const) : ({ kind: "runnable" } as const),
        markSessionIdle: async () => undefined,
        runAgentTurn: async () => {
          runStarted = true;
          const cancellation = currentActivityContext()?.cancellationSignal;
          await Promise.race([
            released,
            new Promise<never>((_resolve, reject) => {
              cancellation?.addEventListener(
                "abort",
                () => {
                  cancellationObserved = true;
                  reject(new Error("stale control cancelled the live turn"));
                },
                { once: true },
              );
            }),
          ]);
          runCompleted = true;
          return { status: "idle" };
        },
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => {
          settlementCalls += 1;
          return { action: "stale" as const };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `wf-${crypto.randomUUID()}`,
          args: [{ ...scope, sessionId: crypto.randomUUID() }],
        });
        await waitFor(() => runStarted);
        await handle.signal("sessionControl");
        await waitFor(() => settlementCalls === 1);
        expect(runCompleted).toBe(false);
        expect(cancellationObserved).toBe(false);
        releaseTurn();
        await handle.result();
        expect(runCompleted).toBe(true);
        expect(cancellationObserved).toBe(false);
        expect(settlementCalls).toBe(1);
      } finally {
        releaseTurn();
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "Pause start-or-signals an idle session with no running workflow",
    async () => {
      // Reproduces the operator-can't-stop bug: a long-lived session that has gone
      // idle has NO running workflow execution. The OLD API client did
      // getHandle(workflowId).signal("sessionControl", …), which throws
      // WorkflowNotFoundError -> a 500. The FIXED client uses signalWithStart
      // exactly as wired below; it must start a fresh sessionWorkflow that
      // observes the Pause already committed by the API and closes through the
      // normal idle settlement, with no active attempt to interrupt.
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `wf-${crypto.randomUUID()}`;
      const idleMarks: unknown[] = [];
      const controls: unknown[] = [];
      const worker = await testWorker(nativeConnection, taskQueue, {
        peekSessionWork: async () => ({ kind: "idle" as const }),
        markSessionIdle: async (input: unknown) => {
          idleMarks.push(input);
        },
        runAgentTurn: async () => ({ status: "idle" }),
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async (input: unknown) => {
          controls.push(input);
          return { action: "continue" as const };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        // EXACT production API-client wiring: no prior workflow.start — the only
        // call is signalWithStart, the start-or-signal path the fixed
        // signalSessionControl uses. Against a not-running workflow this must START it.
        const handle = await client.workflow.signalWithStart("sessionWorkflow", {
          taskQueue,
          workflowId,
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [{ ...scope, sessionId }],
          signal: "sessionControl",
          signalArgs: ["control-event"],
        });
        await handle.result();
        expect(idleMarks).toEqual([{ workspaceId: scope.workspaceId, sessionId }]);
        expect(controls).toHaveLength(0);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "a resume wake racing the final paused settlement cannot be closed into the old run",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const interruptedAttemptId = crypto.randomUUID();
      let pendingInterruption = true;
      let resumedWork = false;
      let turnRuns = 0;
      let releaseSettlement!: () => void;
      const settlementRelease = new Promise<void>((resolve) => {
        releaseSettlement = resolve;
      });
      let settlementEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        settlementEntered = resolve;
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        peekSessionWork: async () => {
          if (pendingInterruption) {
            return {
              kind: "interruption-pending",
              attemptId: interruptedAttemptId,
            } as const;
          }
          return resumedWork && turnRuns === 0
            ? ({ kind: "runnable" } as const)
            : ({ kind: "idle" } as const);
        },
        settleSessionInterruptions: async () => {
          settlementEntered();
          await settlementRelease;
          pendingInterruption = false;
          return { action: "paused" as const };
        },
        runAgentTurn: async (input: { attemptId: string }) => {
          turnRuns += 1;
          return {
            status: "idle" as const,
            turnId: "resumed-turn",
            attemptId: input.attemptId,
          };
        },
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `wf-${crypto.randomUUID()}`,
          args: [{ ...scope, sessionId: crypto.randomUUID() }],
        });
        await entered;
        resumedWork = true;
        await handle.signal("queueChanged");
        releaseSettlement();
        await waitFor(() => turnRuns === 1);
        await handle.result();
        expect(turnRuns).toBe(1);
      } finally {
        releaseSettlement();
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "Steer waits for the activity quiescence receipt then admits one replacement",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `wf-${crypto.randomUUID()}`;
      const first = queuedTurn("event-1");
      const second = queuedTurn("event-2");
      const queuedTurns = [first];
      const runs: WorkflowTestTurn[] = [];
      const controls: unknown[] = [];
      let cancellationWaitAttemptId: string | null = null;
      let reconciliationStarted = false;
      let receiptWakeSent = false;
      let allowFirstRunToFinish = false;
      let wakeWorkflow: (() => Promise<void>) | null = null;
      const admission = createTurnAdmission(queuedTurns, async (_input, turn) => {
        runs.push(turn);
        if (runs.length === 1) {
          while (true) {
            if (allowFirstRunToFinish) break;
            await Bun.sleep(10);
          }
          // Model the exact activity-owned boundary: the hard tool fence has
          // completed, its receipt transaction cleared cancellation-wait, and
          // the same transaction's outbox now wakes this workflow.
          cancellationWaitAttemptId = null;
          await wakeWorkflow?.();
          receiptWakeSent = true;
        }
        return { status: "idle" };
      });
      const peekAdmission = admission.activities.peekSessionWork;
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        peekSessionWork: async () => {
          if (cancellationWaitAttemptId) {
            return {
              kind: "cancellation-wait" as const,
              attemptId: cancellationWaitAttemptId,
            };
          }
          return await peekAdmission();
        },
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async (input: { attemptId: string }) => {
          controls.push(input);
          cancellationWaitAttemptId = input.attemptId;
          return { action: "continue" as const };
        },
        reconcileSessionAttemptQuiescence: async () => {
          if (!cancellationWaitAttemptId) return { action: "quiesced" as const };
          reconciliationStarted = true;
          // Hold an old pending result until the receipt wake has already been
          // accepted. The workflow must not swallow that wake on activity return.
          await waitFor(() => receiptWakeSent, { timeoutMs: temporalWorkflowTestTimeoutMs });
          return { action: "pending" as const };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...scope, sessionId, initialEventId: first.triggerEventId }],
        });
        wakeWorkflow = async () => await handle.signal("queueChanged");
        await waitFor(() => runs.length === 1, {
          timeoutMs: temporalWorkflowTestTimeoutMs,
          describe: () => "initial turn activity was not admitted",
        });
        queuedTurns.push(second);
        await handle.signal("userMessage", second.triggerEventId);
        await handle.signal("sessionControl", "control-event");
        await waitFor(() => reconciliationStarted, {
          timeoutMs: temporalWorkflowTestTimeoutMs,
          describe: () => "workflow did not observe the durable cancellation-wait boundary",
        });
        expect(runs).toHaveLength(1);
        allowFirstRunToFinish = true;
        await waitFor(() => runs.length === 2, {
          timeoutMs: temporalWorkflowTestTimeoutMs,
          describe: () => "replacement turn was not admitted after the quiescence receipt",
        });
        expect(controls).toEqual([
          { ...scope, sessionId, attemptId: expect.any(String), workflowId },
        ]);
        expect(runs[1]).toEqual(second);
        await handle.result();
        expect(runs).toHaveLength(2);
      } finally {
        allowFirstRunToFinish = true;
        worker.shutdown();
        await run;
      }
    },
    quiescenceReceiptTestTimeoutMs,
  );

  test(
    "a paused reconciliation wake settles the exact old attempt without running a turn",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `wf-${crypto.randomUUID()}`;
      const attemptId = crypto.randomUUID();
      const reconciled: unknown[] = [];
      let quiesced = false;
      let runs = 0;
      const admission = createTurnAdmission([], async () => {
        runs += 1;
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        peekSessionWork: async () =>
          quiesced ? { kind: "idle" as const } : { kind: "cancellation-wait" as const, attemptId },
        reconcileSessionAttemptQuiescence: async (input) => {
          reconciled.push(input);
          quiesced = true;
          return { action: "quiesced" as const };
        },
        markSessionIdle: async () => undefined,
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.signalWithStart("sessionWorkflow", {
          taskQueue,
          workflowId,
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [{ ...scope, sessionId }],
          signal: "queueChanged",
          signalArgs: [],
        });
        await handle.result();
        expect(reconciled).toEqual([{ ...scope, sessionId, attemptId, workflowId }]);
        expect(runs).toBe(0);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "Temporal activity failure closes boundedly and a later wake retries exact quiescence",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `wf-${crypto.randomUUID()}`;
      const first = queuedTurn("event-1");
      const second = queuedTurn("event-2");
      const queuedTurns = [first];
      const controls: unknown[] = [];
      let runs = 0;
      let reconciliationAttempts = 0;
      let cancellationWaitAttemptId: string | null = null;
      let terminateFirst = false;
      const admission = createTurnAdmission(queuedTurns, async () => {
        runs += 1;
        if (runs === 1) {
          await waitFor(() => terminateFirst);
          throw new Error("physical cancellation was not confirmed");
        }
        return { status: "idle" };
      });
      const peekAdmission = admission.activities.peekSessionWork;
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        peekSessionWork: async () =>
          cancellationWaitAttemptId
            ? ({
                kind: "cancellation-wait" as const,
                attemptId: cancellationWaitAttemptId,
              } as const)
            : await peekAdmission(),
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async (input: { attemptId: string }) => {
          controls.push(input);
          cancellationWaitAttemptId = input.attemptId;
          terminateFirst = true;
          return { action: "continue" as const };
        },
        reconcileSessionAttemptQuiescence: async () => {
          reconciliationAttempts += 1;
          return { action: "pending" as const };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...scope, sessionId, initialEventId: first.triggerEventId }],
        });
        await waitFor(() => runs === 1);
        queuedTurns.push(second);
        await handle.signal("userMessage", second.triggerEventId);
        await handle.signal("sessionControl", "control-event");
        await handle.result();
        const attemptsAfterFirstClose = reconciliationAttempts;
        expect(attemptsAfterFirstClose).toBeGreaterThanOrEqual(1);

        // Model the still-undelivered wake-outbox revision after the bounded
        // close. signalWithStart must create a fresh run under the same durable
        // workflow identity and retry exact receipt reconciliation without
        // manufacturing quiescence or admitting the fenced replacement.
        const restarted = await client.workflow.signalWithStart("sessionWorkflow", {
          taskQueue,
          workflowId,
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [{ ...scope, sessionId }],
          signal: "queueChanged",
          signalArgs: [],
        });
        await waitFor(() => reconciliationAttempts > attemptsAfterFirstClose, {
          timeoutMs: temporalWorkflowTestTimeoutMs,
          describe: () => "outbox restart did not retry exact quiescence reconciliation",
        });
        await restarted.result();

        expect(runs).toBe(1);
        expect(restarted.firstExecutionRunId).not.toBe(handle.firstExecutionRunId);
        expect(controls).toEqual([
          { ...scope, sessionId, attemptId: expect.any(String), workflowId },
        ]);
      } finally {
        terminateFirst = true;
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "an exact quiescence proof survives signalWithStart, control-worker restart, and DB retries",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `wf-${crypto.randomUUID()}`;
      const replacement = queuedTurn("replacement-event");
      const proof = {
        ...scope,
        sessionId,
        attemptId: crypto.randomUUID(),
        workflowId,
        workflowRunId: crypto.randomUUID(),
        activityId: "old-activity-42",
      };
      let waitingForReceipt = true;
      let receiptAttempts = 0;
      let replacementRuns = 0;
      const persistedProofs: Array<typeof proof> = [];
      let firstReceiptAttempted!: () => void;
      const firstReceiptAttempt = new Promise<void>((resolve) => {
        firstReceiptAttempted = resolve;
      });
      const activities = {
        peekSessionWork: async () => {
          if (waitingForReceipt) {
            return { kind: "cancellation-wait", attemptId: proof.attemptId } as const;
          }
          return replacementRuns === 0
            ? ({ kind: "runnable" } as const)
            : ({ kind: "idle" } as const);
        },
        persistSessionAttemptQuiescence: async (input: typeof proof) => {
          persistedProofs.push(input);
          receiptAttempts += 1;
          if (receiptAttempts === 1) firstReceiptAttempted();
          // Fail multiple real Temporal activity attempts. The workflow's
          // unbounded control-activity retry must retain the signal-owned proof
          // and may not peek/admit replacement work until this succeeds.
          if (receiptAttempts < 3) throw new Error("receipt database unavailable");
          waitingForReceipt = false;
        },
        runAgentTurn: async (input: { attemptId: string }) => {
          replacementRuns += 1;
          return {
            status: "idle" as const,
            turnId: replacement.id,
            attemptId: input.attemptId,
          };
        },
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({ action: "continue" as const }),
      };
      const firstWorker = await testWorker(nativeConnection, taskQueue, activities);
      const firstRun = firstWorker.run();
      let restartedWorker: Awaited<ReturnType<typeof testWorker>> | undefined;
      let restartedRun: Promise<void> | undefined;
      let firstWorkerStopped = false;
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.signalWithStart("sessionWorkflow", {
          taskQueue,
          workflowId,
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [{ ...scope, sessionId }],
          signal: "sessionAttemptQuiesced",
          signalArgs: [proof],
        });
        // The proof is already accepted into durable workflow history. Stop the
        // worker after its first DB activity attempt fails, leave the workflow
        // briefly without a poller, then let a fresh worker execute the exact
        // retained proof's remaining retries.
        await firstReceiptAttempt;
        firstWorker.shutdown();
        await firstRun;
        firstWorkerStopped = true;
        restartedWorker = await testWorker(nativeConnection, taskQueue, activities);
        restartedRun = restartedWorker.run();
        // A duplicate transport signal in the same run is coalesced; the
        // control activity's own retries still execute until the DB succeeds.
        await handle.signal("sessionAttemptQuiesced", proof);
        await handle.result();

        expect(receiptAttempts).toBe(3);
        expect(persistedProofs).toEqual([proof, proof, proof]);
        expect(replacementRuns).toBe(1);
      } finally {
        if (!firstWorkerStopped) firstWorker.shutdown();
        restartedWorker?.shutdown();
        await Promise.all([firstWorkerStopped ? undefined : firstRun, restartedRun]);
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "a late quiescence proof for a read-only session fails once and the workflow closes",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `wf-${crypto.randomUUID()}`;
      const proof = {
        ...scope,
        sessionId,
        attemptId: crypto.randomUUID(),
        workflowId,
        workflowRunId: crypto.randomUUID(),
        activityId: "old-activity-7",
      };
      let receiptAttempts = 0;
      let reconciliations = 0;
      const peeks: string[] = [];
      const worker = await testWorker(nativeConnection, taskQueue, {
        // The session's content was archived after its turn was cancelled; the
        // database refuses the receipt on every attempt, so the activity
        // reports that non-retryably instead of retrying for days.
        persistSessionAttemptQuiescence: async () => {
          receiptAttempts += 1;
          throw ApplicationFailure.create({
            message: SESSION_READ_ONLY_FAILURE_MESSAGE,
            type: SESSION_READ_ONLY_FAILURE_TYPE,
            nonRetryable: true,
          });
        },
        peekSessionWork: async () => {
          peeks.push("read-only");
          return { kind: "read-only" } as const;
        },
        reconcileSessionAttemptQuiescence: async () => {
          reconciliations += 1;
          return { action: "pending" as const };
        },
        runAgentTurn: async () => {
          throw new Error("a read-only session must not dispatch a turn");
        },
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({ action: "continue" as const }),
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.signalWithStart("sessionWorkflow", {
          taskQueue,
          workflowId,
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [{ ...scope, sessionId }],
          signal: "sessionAttemptQuiesced",
          signalArgs: [proof],
        });
        await resultWithin(handle, staleWaitFailFastMs);
        expect(receiptAttempts).toBe(1);
        expect(peeks).toEqual(["read-only"]);
        expect(reconciliations).toBe(0);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "a receipt reconciliation refused as read-only closes the workflow",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `wf-${crypto.randomUUID()}`;
      let reconciliations = 0;
      const worker = await testWorker(nativeConnection, taskQueue, {
        // Archived between this peek and the reconciliation's receipt write.
        peekSessionWork: async () =>
          ({ kind: "cancellation-wait", attemptId: "attempt-archived" }) as const,
        reconcileSessionAttemptQuiescence: async () => {
          reconciliations += 1;
          throw ApplicationFailure.create({
            message: SESSION_READ_ONLY_FAILURE_MESSAGE,
            type: SESSION_READ_ONLY_FAILURE_TYPE,
            nonRetryable: true,
          });
        },
        runAgentTurn: async () => {
          throw new Error("a read-only session must not dispatch a turn");
        },
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({ action: "continue" as const }),
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...scope, sessionId }],
        });
        await resultWithin(handle, staleWaitFailFastMs);
        expect(reconciliations).toBe(1);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test.each(["both signals at once", "control signal after the replacement started"] as const)(
    "Steer while awaiting approval supersedes the blocked turn and continues queued work: %s",
    async (order) => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `wf-${crypto.randomUUID()}`;
      const first = queuedTurn("event-1");
      const second = queuedTurn("event-2");
      const queuedTurns = [first];
      const runs: WorkflowTestTurn[] = [];
      const attempts: string[] = [];
      const controls: Array<{ attemptId: string }> = [];
      const settled: string[] = [];
      let finishReplacement!: () => void;
      const replacementFinishes = new Promise<void>((resolve) => (finishReplacement = resolve));
      const admission = createTurnAdmission(queuedTurns, async (input, turn) => {
        attempts.push(input.attemptId);
        runs.push(turn);
        if (runs.length === 1) return { status: "requires_action" };
        await replacementFinishes;
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async (input: { attemptId: string }) => {
          controls.push(input);
          // As in the database: only an attempt with an interruption is settled.
          if (input.attemptId !== attempts[0] || settled.length > 0) {
            return { action: "stale" as const };
          }
          settled.push(input.attemptId);
          admission.supersede();
          return { action: "continue" as const };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...scope, sessionId, initialEventId: first.triggerEventId }],
        });
        await waitFor(() => runs.length === 1);
        queuedTurns.push(second);
        admission.requestInterruption();
        await handle.signal("userMessage", second.triggerEventId);
        // The message alone already wakes the blocked run, which then settles
        // the Steer and starts the replacement before the control signal lands.
        if (order === "control signal after the replacement started") {
          await waitFor(() => runs.length === 2);
        }
        await handle.signal("sessionControl", "control-event");
        await waitFor(() => runs.length === 2);
        if (order === "control signal after the replacement started") {
          await waitFor(() => controls.length === 2);
          expect(controls[1]!.attemptId).toBe(attempts[1]!);
        }
        finishReplacement();
        await handle.result();
        expect(controls[0]).toEqual({ ...scope, sessionId, attemptId: attempts[0]!, workflowId });
        expect(settled).toEqual([attempts[0]!]);
        expect(runs).toEqual([first, second]);
      } finally {
        finishReplacement();
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "synthesizes goal continuation turns until the goal declines",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const runs: string[] = [];
      const goalChecks: unknown[] = [];
      const queuedTurns = [queuedTurn("event-1")];
      let continuations = 0;
      const admission = createTurnAdmission(queuedTurns, async (_input, turn) => {
        runs.push(turn.triggerEventId);
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
        maybeContinueGoal: async (input: unknown) => {
          goalChecks.push(input);
          if (continuations < 2) {
            continuations += 1;
            queuedTurns.push(queuedTurn(`goal-event-${continuations}`));
            return { action: "continue" };
          }
          return { action: "none" };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const workflowId = `wf-${crypto.randomUUID()}`;
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...scope, sessionId, initialEventId: "event-1" }],
        });
        await handle.result();
        expect(runs).toEqual(["event-1", "goal-event-1", "goal-event-2"]);
        expect(goalChecks.length).toBeGreaterThanOrEqual(3);
        expect(goalChecks[0]).toMatchObject({
          ...scope,
          sessionId,
          workflowId,
        });
      } finally {
        worker.shutdown();
        await run;
      }
    },
    goalContinuationTestTimeoutMs,
  );

  // The activities are scripted with the production contract:
  // a claim refused by the task usage limit settles a completed stop and
  // returns `idle` without model work, and goal materialization pauses an
  // active goal (reason `session_usage_limit`) instead of continuing it. The
  // real Temporal server proves that wakes after exhaustion stay bounded and
  // that raising the limit never restarts work by itself.
  test(
    "session usage limit: one stop per wake, a paused goal, and no restart on raise",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const queuedTurns = [queuedTurn("event-1")];
      let limitReached = false;
      let goal: "active" | "paused" = "active";
      const modelDispatches: string[] = [];
      const stops: string[] = [];
      const goalDecisions: string[] = [];
      const admission = createTurnAdmission(queuedTurns, async (_input, turn) => {
        if (limitReached) {
          // Claim-time refusal: typed non-failure stop, session stays usable.
          stops.push(turn.triggerEventId);
          return { status: "idle" };
        }
        // This admitted call settles past the limit (overshoot is allowed).
        modelDispatches.push(turn.triggerEventId);
        limitReached = true;
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
        maybeContinueGoal: async () => {
          if (goal === "active" && limitReached) {
            goal = "paused";
            goalDecisions.push("paused:session_usage_limit");
            return { action: "none" };
          }
          if (goal === "active") {
            goalDecisions.push("continue");
            queuedTurns.push(queuedTurn(`goal-event-${goalDecisions.length}`));
            return { action: "continue" };
          }
          goalDecisions.push("none");
          return { action: "none" };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const workflowId = `wf-${crypto.randomUUID()}`;
        const options = {
          taskQueue,
          workflowId,
          args: [{ ...scope, sessionId, initialEventId: "event-1" }],
        };
        await (await client.workflow.start("sessionWorkflow", options)).result();
        expect(modelDispatches).toEqual(["event-1"]);
        expect(goal).toBe("paused");

        // A child result or an existing-session schedule queued work before the
        // edge could refuse it: the claim stops once and the run closes.
        queuedTurns.push(queuedTurn("child-result-1"));
        await (
          await client.workflow.signalWithStart("sessionWorkflow", {
            ...options,
            workflowIdReusePolicy: "ALLOW_DUPLICATE",
            signal: "userMessage",
            signalArgs: ["child-result-1"],
          })
        ).result();
        // Repeated wakes with nothing admitted run no turn at all.
        for (let wake = 0; wake < 3; wake += 1) {
          await (
            await client.workflow.signalWithStart("sessionWorkflow", {
              ...options,
              workflowIdReusePolicy: "ALLOW_DUPLICATE",
              signal: "userMessage",
              signalArgs: [`wake-${wake}`],
            })
          ).result();
        }
        // Raising the limit does not resume the paused goal or queue work.
        limitReached = false;
        await (
          await client.workflow.signalWithStart("sessionWorkflow", {
            ...options,
            workflowIdReusePolicy: "ALLOW_DUPLICATE",
            signal: "userMessage",
            signalArgs: ["after-raise"],
          })
        ).result();

        expect(modelDispatches).toEqual(["event-1"]);
        expect(stops).toEqual(["child-result-1"]);
        expect(goal).toBe("paused");
        expect(goalDecisions[0]).toBe("paused:session_usage_limit");
        expect(goalDecisions.filter((decision) => decision === "continue")).toEqual([]);
        expect(goalDecisions.filter((decision) => decision.startsWith("paused"))).toHaveLength(1);
        expect(queuedTurns).toEqual([]);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    goalContinuationTestTimeoutMs,
  );

  test(
    "retries a lost goal-activity response after commit without materializing a second continuation",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const queuedTurns = [queuedTurn("event-1")];
      const runs: string[] = [];
      let goalActivityAttempts = 0;
      let materializations = 0;
      let committedGoalTurn: WorkflowTestTurn | null = null;
      const admission = createTurnAdmission(queuedTurns, async (_input, turn) => {
        runs.push(turn.triggerEventId);
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({ action: "continue" as const }),
        maybeContinueGoal: async () => {
          goalActivityAttempts += 1;
          if (!committedGoalTurn) {
            materializations += 1;
            committedGoalTurn = queuedTurn("goal-after-lost-response");
            queuedTurns.push(committedGoalTurn);
            // The database commit won, but the activity response was lost.
            throw new Error("simulated response loss after goal commit");
          }
          if (queuedTurns.includes(committedGoalTurn)) {
            return { action: "continue" as const };
          }
          return { action: "none" as const };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `wf-${crypto.randomUUID()}`,
          args: [{ ...scope, sessionId, initialEventId: "event-1" }],
        });
        await handle.result();
        expect(runs).toEqual(["event-1", "goal-after-lost-response"]);
        expect(materializations).toBe(1);
        expect(goalActivityAttempts).toBe(3);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "a held goal closes the run without polling and the deadline wake restarts the continuation",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const queuedTurns = [queuedTurn("event-1")];
      const runs: string[] = [];
      const goalDecisions: string[] = [];
      let holdCurrent = true;
      let continued = false;
      const admission = createTurnAdmission(queuedTurns, async (_input, turn) => {
        runs.push(turn.triggerEventId);
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({ action: "continue" as const }),
        maybeContinueGoal: async () => {
          // The DB materializer returns `held` while the declaring turn is the
          // latest finished turn and the deadline is ahead; it arms a delayed
          // outbox wake at the deadline instead of materializing work.
          if (holdCurrent) {
            goalDecisions.push("held");
            return { action: "held" as const };
          }
          if (!continued) {
            continued = true;
            queuedTurns.push(queuedTurn("goal-after-hold"));
            goalDecisions.push("continue");
            return { action: "continue" as const };
          }
          goalDecisions.push("none");
          return { action: "none" as const };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const workflowId = `wf-${crypto.randomUUID()}`;
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...scope, sessionId, initialEventId: "event-1" }],
        });
        await handle.result();
        // The run closed like an idle goal: one turn, no synthesized
        // continuation, no polling loop while the hold is current.
        expect(runs).toEqual(["event-1"]);
        expect(goalDecisions.length).toBeGreaterThanOrEqual(1);
        expect(goalDecisions.every((decision) => decision === "held")).toBe(true);

        // The deadline passes: the wake-outbox dispatcher restarts the closed
        // workflow through the same signalWithStart path it uses for every
        // undelivered revision, and the materializer now continues.
        holdCurrent = false;
        const restarted = await client.workflow.signalWithStart("sessionWorkflow", {
          taskQueue,
          workflowId,
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [{ ...scope, sessionId }],
          signal: "queueChanged",
        });
        await restarted.result();
        expect(runs).toEqual(["event-1", "goal-after-hold"]);
        expect(goalDecisions).toContain("continue");
        expect(goalDecisions[goalDecisions.length - 1]).toBe("none");
      } finally {
        worker.shutdown();
        await run;
      }
    },
    goalContinuationTestTimeoutMs,
  );

  test(
    "a deferred (idle-backoff) goal closes the run like a hold and the delayed wake restarts it",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const queuedTurns = [queuedTurn("event-1")];
      const runs: string[] = [];
      const goalDecisions: string[] = [];
      let backoffCurrent = true;
      let continued = false;
      const admission = createTurnAdmission(queuedTurns, async (_input, turn) => {
        runs.push(turn.triggerEventId);
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({ action: "continue" as const }),
        maybeContinueGoal: async () => {
          // The DB materializer returns `deferred` while the previous no-input
          // continuation finished less than its pacing delay ago; it arms a
          // delayed outbox wake at that deadline instead of a Temporal timer.
          if (backoffCurrent) {
            goalDecisions.push("deferred");
            return { action: "deferred" as const };
          }
          if (!continued) {
            continued = true;
            queuedTurns.push(queuedTurn("goal-after-backoff"));
            goalDecisions.push("continue");
            return { action: "continue" as const };
          }
          goalDecisions.push("none");
          return { action: "none" as const };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const workflowId = `wf-${crypto.randomUUID()}`;
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...scope, sessionId, initialEventId: "event-1" }],
        });
        await handle.result();
        // No synthesized continuation and no polling while deferred: the run
        // closes exactly like an idle or held goal.
        expect(runs).toEqual(["event-1"]);
        expect(goalDecisions.length).toBeGreaterThanOrEqual(1);
        expect(goalDecisions.every((decision) => decision === "deferred")).toBe(true);

        // The pacing deadline passes (or new input pulls it to now): the
        // wake-outbox dispatcher restarts the closed workflow through
        // signalWithStart and the materializer continues.
        backoffCurrent = false;
        const restarted = await client.workflow.signalWithStart("sessionWorkflow", {
          taskQueue,
          workflowId,
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [{ ...scope, sessionId }],
          signal: "queueChanged",
        });
        await restarted.result();
        expect(runs).toEqual(["event-1", "goal-after-backoff"]);
        expect(goalDecisions).toContain("continue");
        expect(goalDecisions[goalDecisions.length - 1]).toBe("none");
      } finally {
        worker.shutdown();
        await run;
      }
    },
    goalContinuationTestTimeoutMs,
  );

  test(
    "holds the loop for continueDelayMs before the goal continuation check",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const delayMs = 1500;
      let segmentReturnedAt = 0;
      let goalCheckedAt = 0;
      const admission = createTurnAdmission([queuedTurn("event-1")], async () => {
        segmentReturnedAt = Date.now();
        // Provider backpressure idle: the workflow must hold the loop before
        // admitting the goal continuation.
        return { status: "idle", continueDelayMs: delayMs };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
        maybeContinueGoal: async () => {
          if (!goalCheckedAt) {
            goalCheckedAt = Date.now();
          }
          return { action: "none" };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `wf-${crypto.randomUUID()}`,
          args: [{ ...scope, sessionId, initialEventId: "event-1" }],
        });
        await handle.result();
        expect(segmentReturnedAt).toBeGreaterThan(0);
        expect(goalCheckedAt).toBeGreaterThan(0);
        // Generous lower bound to absorb timer scheduling slack.
        expect(goalCheckedAt - segmentReturnedAt).toBeGreaterThanOrEqual(delayMs - 300);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    goalContinuationTestTimeoutMs,
  );

  test(
    "a failed goal check persists a wake and signal-with-start resumes it exactly once",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const idleMarks: unknown[] = [];
      const goalRetryWakes: unknown[] = [];
      const queuedTurns = [queuedTurn("event-1")];
      const runs: string[] = [];
      let goalActivityAttempts = 0;
      let retryAdmitted = false;
      let continuations = 0;
      const admission = createTurnAdmission(queuedTurns, async (_input, turn) => {
        runs.push(turn.triggerEventId);
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async (input: unknown) => {
          idleMarks.push(input);
        },
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
        maybeContinueGoal: async () => {
          goalActivityAttempts += 1;
          if (!retryAdmitted) {
            throw new Error("goal store unavailable");
          }
          if (continuations === 0) {
            continuations += 1;
            queuedTurns.push(queuedTurn("goal-after-outbox-wake"));
            return { action: "continue" as const };
          }
          return { action: "none" as const };
        },
        enqueueGoalRetryWake: async (input: unknown) => {
          goalRetryWakes.push(input);
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const workflowId = `wf-${crypto.randomUUID()}`;
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...scope, sessionId, initialEventId: "event-1" }],
        });
        await handle.result();
        expect(runs).toEqual(["event-1"]);
        expect(goalActivityAttempts).toBe(3);
        expect(goalRetryWakes).toEqual([
          {
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            sessionId,
            workflowId: expect.any(String),
          },
        ]);
        expect(idleMarks).toEqual([{ workspaceId: scope.workspaceId, sessionId }]);

        // Model the due outbox repair: signalWithStart must create a new run
        // under the same durable workflow identity after the first run closed.
        retryAdmitted = true;
        const restarted = await client.workflow.signalWithStart("sessionWorkflow", {
          taskQueue,
          workflowId,
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [{ ...scope, sessionId }],
          signal: "queueChanged",
          signalArgs: [],
        });
        await restarted.result();
        expect(restarted.firstExecutionRunId).not.toBe(handle.firstExecutionRunId);
        expect(runs).toEqual(["event-1", "goal-after-outbox-wake"]);
        expect(continuations).toBe(1);
        expect(goalRetryWakes).toHaveLength(1);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    goalContinuationTestTimeoutMs,
  );

  test(
    "dispatches document index workflow activity",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const calls: unknown[] = [];
      const worker = await jobWorker(nativeConnection, taskQueue, {
        indexDocument: async (input: unknown) => {
          calls.push(input);
          return {
            id: "document-1",
            baseId: "base-1",
            fileId: "file-1",
            status: "ready",
            title: "runbook.txt",
            parser: "liteparse",
            chunkCount: 1,
            error: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
        },
        runAgentTurn: async () => ({ status: "idle" }),
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("documentIndexWorkflow", {
          taskQueue,
          workflowId: `wf-${crypto.randomUUID()}`,
          args: [
            {
              accountId: scope.accountId,
              workspaceId: scope.workspaceId,
              documentId: "document-1",
              authorityKind: "workspace",
              authorityWorkspaceId: scope.workspaceId,
              authoritySubjectId: null,
            },
          ],
        });
        const result = await handle.result();
        expect(calls).toEqual([
          {
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            documentId: "document-1",
            authorityKind: "workspace",
            authorityWorkspaceId: scope.workspaceId,
            authoritySubjectId: null,
          },
        ]);
        expect(result).toMatchObject({ id: "document-1", status: "ready" });
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "a waiting document's next round runs once, on the unchanged document workflow",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const client = sessionClient(connection);
      const starts = createWorkerWorkflowStarts(
        { temporalTaskQueue: taskQueue },
        client.workflow as never,
      );
      const input = { ...scope, documentId: crypto.randomUUID() };
      const workflowId = `document-index-${input.documentId}-${crypto.randomUUID()}`;
      const next = {
        workspaceId: scope.workspaceId,
        workflowId: documentIndexRoundWorkflowId(workflowId, 1),
        delayMs: 500,
        input: { ...input, wait: { round: 1, reads: 1, large: true } },
      };
      const calls: unknown[] = [];
      const answers: string[] = [];
      const worker = await jobWorker(nativeConnection, taskQueue, {
        indexDocument: async (received: { wait?: unknown }) => {
          calls.push(received);
          if (received.wait) return { status: "ready" };
          // An attempt whose answer was lost starts the same round again.
          answers.push(await starts.startDocumentIndexRound(next));
          answers.push(await starts.startDocumentIndexRound(next));
          return { status: "queued" };
        },
        runAgentTurn: async () => ({ status: "idle" }),
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({ action: "continue" as const }),
      });
      const run = worker.run();
      try {
        const handle = await client.workflow.start("documentIndexWorkflow", {
          taskQueue,
          workflowId,
          args: [input],
        });
        expect(await handle.result()).toMatchObject({ status: "queued" });
        expect(await client.workflow.getHandle(next.workflowId).result()).toMatchObject({
          status: "ready",
        });
        // Also after the round has ended.
        answers.push(await starts.startDocumentIndexRound(next));
        expect(answers).toEqual(["started", "already_running", "already_running"]);
        expect(calls).toEqual([input, next.input]);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  temporalOnlyTest(
    "replays historical three-field document index workflow history",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const workflowId = `wf-${crypto.randomUUID()}`;
      const historicalInput = {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        documentId: "historical-document-1",
      };
      const calls: unknown[] = [];
      const worker = await testWorker(nativeConnection, taskQueue, {
        indexDocument: async (input: unknown) => {
          calls.push(input);
          return {
            id: historicalInput.documentId,
            baseId: "base-1",
            fileId: "file-1",
            status: "ready",
            title: "historical-runbook.txt",
            parser: "liteparse",
            chunkCount: 1,
            error: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
        },
        runAgentTurn: async () => ({ status: "idle" }),
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("documentIndexWorkflow", {
          taskQueue,
          workflowId,
          args: [historicalInput],
        });
        await handle.result();
        expect(calls).toEqual([historicalInput]);
        await Worker.runReplayHistory(
          { workflowsPath: workflowDefinitionsPath },
          await handle.fetchHistory(),
          workflowId,
        );
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  temporalOnlyTest(
    "sandbox reaper schedule is replay-safe in both rolling-deploy directions",
    async () => {
      const execute = async (workflowsPath: string, label: string) => {
        const taskQueue = `sandbox-reaper-replay-${label}-${crypto.randomUUID()}`;
        const workflowId = `sandbox-reaper-replay-${label}-${crypto.randomUUID()}`;
        const worker = await Worker.create({
          connection: nativeConnection,
          namespace: "default",
          taskQueue,
          workflowsPath,
          activities: { reapSandboxLeases: async () => undefined },
        });
        const run = worker.run();
        try {
          const client = sessionClient(connection);
          const handle = await client.workflow.start("sandboxReaperWorkflow", {
            taskQueue,
            workflowId,
          });
          await handle.result();
          return { history: await handle.fetchHistory(), workflowId };
        } finally {
          worker.shutdown();
          await run;
        }
      };

      const legacy = await execute(legacySandboxReaperWorkflowPath, "legacy");
      await Worker.runReplayHistory(
        { workflowsPath: workflowDefinitionsPath },
        legacy.history,
        legacy.workflowId,
      );

      const current = await execute(workflowDefinitionsPath, "current");
      await Worker.runReplayHistory(
        { workflowsPath: legacySandboxReaperWorkflowPath },
        current.history,
        current.workflowId,
      );
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "file upload reaper preserves activity order and replays retired-patch histories",
    async () => {
      const legacyPath = new URL(
        "../../apps/worker/test/fixtures/legacy-file-upload-reaper-workflow.ts",
        import.meta.url,
      ).pathname;
      const legacyExpected = [
        "reapExpiredFileUploads",
        "maintainRetainedScreenshots",
        "maintainBrowserStateArtifacts",
        "recoverVideoGenerationWorkflows",
        "recoverSessionTitleWorkflows",
        "recoverRecordingWorkflows",
        "applyRecordingRetention",
        "reconcileRecentModelCallFacts",
      ];
      // The turn timing, Nango connection and environment verification sweeps
      // are patched steps after the existing ones.
      const currentExpected = [
        ...legacyExpected,
        "recordRecentTurnTimingProfiles",
        "sweepUnusedNangoConnections",
        "settleEndedRigVerifications",
      ];
      const execute = async (workflowsPath: string, expected: string[]) => {
        const taskQueue = `reaper-retirement-${crypto.randomUUID()}`;
        const calls: string[] = [];
        const activities = Object.fromEntries(
          currentExpected.map((name) => [
            name,
            async () => {
              calls.push(name);
            },
          ]),
        );
        // The job engine runs the current sweep order; it has no bundles.
        const worker =
          backend === "postgres"
            ? await postgresJobWorker(orchestratorDatabase!, activities)
            : await Worker.create({
                connection: nativeConnection,
                taskQueue,
                workflowsPath,
                activities,
              });
        const run = worker.run();
        try {
          const client = sessionClient(connection);
          const workflowId = `reaper-retirement-${crypto.randomUUID()}`;
          const handle = await client.workflow.start("fileUploadReaperWorkflow", {
            taskQueue,
            workflowId,
          });
          await handle.result();
          expect(calls).toEqual(expected);
          return {
            history: backend === "temporal" ? await handle.fetchHistory() : undefined,
            workflowId,
          };
        } finally {
          worker.shutdown();
          await run;
        }
      };
      if (backend === "postgres") {
        // Legacy-bundle histories and their replay are Temporal's.
        await execute(workflowDefinitionsPath, currentExpected);
        return;
      }
      const legacy = await execute(legacyPath, legacyExpected);
      await Worker.runReplayHistory(
        { workflowsPath: workflowDefinitionsPath },
        legacy.history!,
        legacy.workflowId,
      );
      const current = await execute(workflowDefinitionsPath, currentExpected);
      await Worker.runReplayHistory(
        { workflowsPath: workflowDefinitionsPath },
        current.history!,
        current.workflowId,
      );
      // A run that reached the patched sweep needs a worker that has it; an
      // older worker that picks up its next task fails it and Temporal retries
      // it on a current worker. Each run is one short sweep.
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "a step that fails for good leaves the rest of its background workflow running",
    async () => {
      const cases = [
        {
          workflowType: "fileUploadReaperWorkflow",
          args: [],
          failing: "maintainRetainedScreenshots",
          expected: [
            "reapExpiredFileUploads",
            "maintainRetainedScreenshots",
            "maintainBrowserStateArtifacts",
            "recoverVideoGenerationWorkflows",
            "recoverSessionTitleWorkflows",
            "recoverRecordingWorkflows",
            "applyRecordingRetention",
            "reconcileRecentModelCallFacts",
            "recordRecentTurnTimingProfiles",
            "sweepUnusedNangoConnections",
            "settleEndedRigVerifications",
          ],
        },
        {
          workflowType: "sessionStorageMaintenanceWorkflow",
          args: [],
          failing: "maintainSessionStorage",
          expected: ["maintainSessionStorage", "archiveIdleSessions"],
        },
        {
          workflowType: "orgAgentPublishMoveWorkflow",
          args: [{ accountId: crypto.randomUUID(), operationId: crypto.randomUUID() }],
          failing: "beginOrgAgentPublishMove",
          expected: ["beginOrgAgentPublishMove", "finishOrgAgentPublishMove"],
        },
      ];
      const calls: Array<{ name: string; input: unknown }> = [];
      const failing = new Set(cases.map((item) => item.failing));
      const taskQueue = `failed-step-${crypto.randomUUID()}`;
      const worker = await jobWorker(nativeConnection, taskQueue, {
        runAgentTurn: async () => ({ status: "idle" }),
        ...Object.fromEntries(
          cases
            .flatMap((item) => item.expected)
            .map((name) => [
              name,
              async (input: unknown) => {
                calls.push({ name, input });
                if (failing.has(name)) throw ApplicationFailure.nonRetryable(`${name} is broken`);
              },
            ]),
        ),
      });
      const run = worker.run();
      try {
        for (const item of cases) {
          calls.length = 0;
          const handle = await sessionClient(connection).workflow.start(item.workflowType, {
            taskQueue,
            workflowId: `failed-step-${crypto.randomUUID()}`,
            args: item.args,
          });
          // The run still ends failed, so the failure stays visible.
          const failure = await resultWithin(handle, 20_000).then(
            () => undefined,
            (error: Error) => error,
          );
          expect(failure).toBeInstanceOf(Error);
          expect(failure!.message).not.toContain("still waiting");
          expect(calls.map((call) => call.name)).toEqual(item.expected);
          if (item.workflowType === "orgAgentPublishMoveWorkflow") {
            expect(calls.at(-1)!.input).toMatchObject({ status: "failed", remainingDeferred: 0 });
          }
        }
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "scheduled task fire workflow delegates one durable dispatch activity",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const dispatches: unknown[] = [];
      const sessionId = crypto.randomUUID();
      const triggerEventId = crypto.randomUUID();
      const childWorkflowId = `session-${sessionId}`;
      const worker = await jobWorker(nativeConnection, taskQueue, {
        runAgentTurn: async () => ({ status: "idle" }),
        dispatchScheduledTaskRun: async (input: unknown) => {
          dispatches.push(input);
          return {
            action: "start",
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            sessionId,
            triggerEventId,
            workflowId: childWorkflowId,
            workflowWakeRevision: 1,
          };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("scheduledTaskFireWorkflow", {
          taskQueue,
          workflowId: `scheduled-fire-${crypto.randomUUID()}`,
          args: [
            {
              ...scope,
              taskId: crypto.randomUUID(),
              triggerType: "scheduled",
            },
          ],
        });
        await handle.result();
        expect(dispatches).toHaveLength(1);
        expect(dispatches[0]).toMatchObject({
          workspaceId: scope.workspaceId,
          triggerType: "scheduled",
        });
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "scheduled fires wait for their paced start slot; manual fires and pacing failures start at once",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const reservations: unknown[] = [];
      const dispatchedAt = new Map<string, number>();
      let failReservation = false;
      const worker = await jobWorker(nativeConnection, taskQueue, {
        runAgentTurn: async () => ({ status: "idle" }),
        reserveScheduledTaskStartSlot: async (input: unknown) => {
          reservations.push(input);
          if (failReservation) throw new Error("pacing store unavailable");
          return { delayMs: 1_500 };
        },
        dispatchScheduledTaskRun: async (input: { taskId: string }) => {
          dispatchedAt.set(input.taskId, Date.now());
          return { action: "blocked", reason: "test" };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const fire = async (args: Record<string, unknown>) => {
          const taskId = crypto.randomUUID();
          const startedAt = Date.now();
          const handle = await client.workflow.start("scheduledTaskFireWorkflow", {
            taskQueue,
            workflowId: `scheduled-fire-${crypto.randomUUID()}`,
            args: [{ ...scope, taskId, ...args }],
          });
          await handle.result();
          return dispatchedAt.get(taskId)! - startedAt;
        };

        const scheduledWait = await fire({ triggerType: "scheduled" });
        expect(reservations).toEqual([
          {
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            taskId: expect.any(String),
          },
        ]);
        expect(scheduledWait).toBeGreaterThanOrEqual(1_400);

        await fire({
          triggerType: "manual",
          agentRunUsageIdempotencyKey: `test:paced-manual:${crypto.randomUUID()}`,
          initiator: { kind: "subject", subjectId: crypto.randomUUID() },
        });
        await fire({ triggerType: "event" });
        expect(reservations).toHaveLength(1);

        failReservation = true;
        await fire({ triggerType: "scheduled" });
        expect(reservations.length).toBeGreaterThan(1);
        expect(dispatchedAt.size).toBe(4);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  temporalOnlyTest(
    "scheduled fires from before start pacing replay on the current workflow; paced fires pin the patch",
    async () => {
      const legacyPath = new URL(
        "../../apps/worker/test/fixtures/legacy-scheduled-task-fire-workflow.ts",
        import.meta.url,
      ).pathname;
      const scope = workflowScope();
      const execute = async (workflowsPath: string, label: string) => {
        const taskQueue = `scheduled-pacing-replay-${label}-${crypto.randomUUID()}`;
        const workflowId = `scheduled-pacing-replay-${label}-${crypto.randomUUID()}`;
        const worker = await Worker.create({
          connection: nativeConnection,
          namespace: "default",
          taskQueue,
          workflowsPath,
          activities: {
            reserveScheduledTaskStartSlot: async () => ({ delayMs: 50 }),
            dispatchScheduledTaskRun: async () => ({ action: "blocked", reason: "test" }),
            recordScheduledTaskDispatchFailure: async () => undefined,
          },
        });
        const run = worker.run();
        try {
          const client = sessionClient(connection);
          const handle = await client.workflow.start("scheduledTaskFireWorkflow", {
            taskQueue,
            workflowId,
            args: [{ ...scope, taskId: crypto.randomUUID(), triggerType: "scheduled" }],
          });
          await handle.result();
          return { history: await handle.fetchHistory(), workflowId };
        } finally {
          worker.shutdown();
          await run;
        }
      };

      // A fire started by the previous release replays on this one without
      // pacing (the patch is false while replaying its history).
      const legacy = await execute(legacyPath, "legacy");
      expect(patchIds(legacy.history)).not.toContain("scheduled-task-start-pacing-v1");
      await Worker.runReplayHistory(
        { workflowsPath: workflowDefinitionsPath },
        legacy.history,
        legacy.workflowId,
      );

      // A paced fire records the patch, its reservation and its wait, and
      // replays on the current workflow.
      const current = await execute(workflowDefinitionsPath, "current");
      expect(patchIds(current.history)).toContain("scheduled-task-start-pacing-v1");
      expect(current.history.events?.some((event) => !!event.timerStartedEventAttributes)).toBe(
        true,
      );
      await Worker.runReplayHistory(
        { workflowsPath: workflowDefinitionsPath },
        current.history,
        current.workflowId,
      );
      // Rolling back is not replay-safe for a fire still waiting for its slot
      // (at most the configured cap): the previous release does not know the
      // reservation or the wait. That direction is documented, not replayed
      // here (the SDK replayer does not settle on that mismatch).
    },
    temporalWorkflowTestTimeoutMs,
  );

  test("exhausted scheduled and event dispatches record failed runs and notify the owner once", async () => {
    const { createControlActivities } = await import("../../apps/worker/src/activities-control");
    const { createScheduledTaskActivities } =
      await import("../../apps/worker/src/activities/scheduled-tasks/activities");
    const { reviewScheduledTaskBlockerInventory } =
      await import("../../apps/api/src/scheduled-task-blockers");
    const {
      createDb,
      createScheduledTask,
      getScheduledTask,
      getScheduledTaskBlockers,
      getScheduledTaskRunByProducerKey,
      listScheduledTaskRuns,
    } = await import("@opengeni/db");
    const { acquireSharedTestDatabase } = await import("@opengeni/testing/shared-pg");
    const { MemoryEventBus } = await import("@opengeni/testing/fakes");
    const { testSettings } = await import("@opengeni/testing/settings");
    const shared = await acquireSharedTestDatabase("scheduled-dispatch-exhaustion");
    if (!shared) throw new Error("Real PostgreSQL is required");
    const db = createDb(shared.appUrl);
    try {
      const subjectId = crypto.randomUUID();
      const access = await bootstrapWorkspace(db.db, {
        accountExternalSource: "test",
        accountExternalId: crypto.randomUUID(),
        accountName: "Schedule dispatch",
        workspaceExternalSource: "test",
        workspaceExternalId: crypto.randomUUID(),
        workspaceName: "Schedule dispatch",
        subjectId,
      });
      const { accountId, workspaceId } = access.workspaceGrants[0]!;
      const schedule = {
        accountId,
        workspaceId,
        name: "Review activity",
        status: "active" as const,
        schedule: { type: "interval" as const, everySeconds: 3_600 },
        runMode: "new_session_per_run" as const,
        overlapPolicy: "allow_concurrent" as const,
        agentConfig: { prompt: "Review activity", resources: [], tools: [], metadata: {} },
        metadata: {},
      };
      const task = await createScheduledTask(db.db, {
        ...schedule,
        temporalScheduleId: `schedule-${crypto.randomUUID()}`,
        createdBy: { kind: "subject", subjectId },
      });
      expect(task.ownerSubjectId).toBe(subjectId);

      const bus = new MemoryEventBus();
      const activityAttempts: number[] = [];
      const receiptAttempts: number[] = [];
      const dispatch = createScheduledTaskActivities(async () => {
        activityAttempts.push(currentActivityContext()!.info.attempt);
        throw new Error("synthetic private database detail");
      });
      const recording = createControlActivities({
        db: db.db,
        bus,
        settings: testSettings({ databaseUrl: shared.appUrl }),
      });
      // A real write failure in the existing best-effort inbox trigger must
      // roll back the occurrence and review, so Temporal can retry all three.
      await shared.admin`
        create function fail_scheduled_dispatch_inbox_insert() returns trigger
        language plpgsql as $$ begin raise exception 'synthetic inbox write failure'; end; $$`;
      await shared.admin`
        create trigger fail_scheduled_dispatch_inbox_insert before insert on opengeni_private.inbox_items
        for each row execute function fail_scheduled_dispatch_inbox_insert()`;
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const activities = {
        ...recording,
        dispatchScheduledTaskRun: dispatch.dispatchScheduledTaskRun,
        recordScheduledTaskDispatchFailure: async (
          input: Parameters<typeof recording.recordScheduledTaskDispatchFailure>[0],
        ) => {
          const attempt = currentActivityContext()!.info.attempt;
          receiptAttempts.push(attempt);
          if (input.triggerType === "scheduled" && attempt === 1) {
            try {
              await recording.recordScheduledTaskDispatchFailure(input);
            } finally {
              await shared.admin`
                drop trigger fail_scheduled_dispatch_inbox_insert on opengeni_private.inbox_items`;
            }
            return;
          }
          await recording.recordScheduledTaskDispatchFailure(input);
          if (attempt === (input.triggerType === "scheduled" ? 2 : 1)) {
            throw new Error("synthetic receipt acknowledgement loss");
          }
        },
      };
      const worker =
        backend === "postgres"
          ? await postgresJobWorker(
              orchestratorDatabase!,
              activities as unknown as Record<string, (...args: any[]) => Promise<unknown>>,
            )
          : await Worker.create({
              connection: nativeConnection,
              taskQueue,
              workflowsPath: workflowDefinitionsPath,
              activities,
            });
      const run = worker.run();
      try {
        const temporal = sessionClient(connection);
        for (const triggerType of ["scheduled", "event"] as const) {
          const workflowId =
            triggerType === "event"
              ? `scheduled-task-event:${crypto.randomUUID()}`
              : `scheduled-fire-${crypto.randomUUID()}`;
          activityAttempts.length = 0;
          receiptAttempts.length = 0;
          const fire = await temporal.workflow.start("scheduledTaskFireWorkflow", {
            taskQueue,
            workflowId,
            args: [{ accountId, workspaceId, taskId: task.id, triggerType }],
          });
          await expect(fire.result()).rejects.toThrow("Workflow execution failed");
          expect(activityAttempts).toEqual([1, 2, 3, 4, 5]);

          const runs = await listScheduledTaskRuns(db.db, workspaceId, task.id);
          expect(runs).toHaveLength(triggerType === "scheduled" ? 1 : 2);
          expect(receiptAttempts).toEqual(triggerType === "scheduled" ? [1, 2, 3] : [1, 2]);
          const failed = await getScheduledTaskRunByProducerKey(db.db, {
            workspaceId,
            taskId: task.id,
            triggerType,
            producerKey: workflowId,
          });
          expect(failed).toMatchObject({
            triggerType,
            status: "failed",
            error: "scheduled_dispatch_exhausted",
            sessionId: null,
            completedAt: expect.any(String),
          });
          const notices = await shared.admin`
              select recipient_subject_id, status, body from opengeni_private.inbox_items
              where source_key like ${`scheduled-task-blocker:${task.id}:%`}`;
          expect([...notices]).toEqual([
            {
              recipient_subject_id: subjectId,
              status: "open",
              body: expect.stringContaining("after several attempts"),
            },
          ]);
          await reviewScheduledTaskBlockerInventory({ db: db.db, bus });
          expect((await getScheduledTask(db.db, workspaceId, task.id))?.status).toBe("active");
        }
      } finally {
        worker.shutdown();
        await run;
      }
      const ownerless = await createScheduledTask(db.db, {
        ...schedule,
        temporalScheduleId: `schedule-${crypto.randomUUID()}`,
      });
      expect(ownerless.ownerSubjectId).toBeNull();
      await recording.recordScheduledTaskDispatchFailure({
        workspaceId,
        taskId: ownerless.id,
        triggerType: "scheduled",
        producerKey: `scheduled-fire-${crypto.randomUUID()}`,
      });
      expect(await listScheduledTaskRuns(db.db, workspaceId, ownerless.id)).toMatchObject([
        { status: "failed", error: "scheduled_dispatch_exhausted" },
      ]);
      expect((await getScheduledTaskBlockers(db.db, workspaceId, [ownerless.id])).size).toBe(0);
    } finally {
      await db.close();
      await shared.release();
    }
  }, 180_000);

  test.each([
    ["a repository", "disconnected", "account_inactive"],
    ["a repository", "no longer chosen", "selection_unavailable"],
    ["all repositories", "no longer chosen", "selection_unavailable"],
  ] as const)(
    "a schedule with %s of a personal GitHub that is %s is refused once and paused; an outage is retried",
    async (uses, gone, reason) => {
      const { createControlActivities } = await import("../../apps/worker/src/activities-control");
      const { createScheduledTaskActivities } =
        await import("../../apps/worker/src/activities/scheduled-tasks/activities");
      const { reviewScheduledTaskBlockerInventory } =
        await import("../../apps/api/src/scheduled-task-blockers");
      const { personalGitHubSchedule } =
        await import("../../apps/worker/test/fixtures/personal-github-schedule");
      const {
        createDb,
        disconnectConnectionIdempotently,
        getScheduledTask,
        getScheduledTaskBlockers,
        listScheduledTaskRuns,
      } = await import("@opengeni/db");
      const { acquireSharedTestDatabase } = await import("@opengeni/testing/shared-pg");
      const { MemoryEventBus } = await import("@opengeni/testing/fakes");
      const { testSettings } = await import("@opengeni/testing/settings");
      const shared = await acquireSharedTestDatabase("scheduled-personal-github");
      if (!shared) throw new Error("Real PostgreSQL is required");
      const db = createDb(shared.appUrl);
      try {
        const f = await personalGitHubSchedule(shared.admin, db.db, uses);
        const { workspaceId, accountId, task } = f;
        const bus = new MemoryEventBus();
        const control = createControlActivities({
          db: db.db,
          bus,
          settings: testSettings({ databaseUrl: shared.appUrl }),
        });
        const { dispatchScheduledTaskRun } = createScheduledTaskActivities(
          async () => ({ settings: f.settings, db: db.db, bus }) as never,
        );
        const attempts: number[] = [];
        let before = async (_attempt: number) => {};
        const activities = {
          ...control,
          dispatchScheduledTaskRun: async (
            input: Parameters<typeof dispatchScheduledTaskRun>[0],
          ) => {
            const { attempt } = currentActivityContext()!.info;
            attempts.push(attempt);
            await before(attempt);
            return await dispatchScheduledTaskRun(input);
          },
          wakeSessionWorkflow: async () => undefined,
        };
        const taskQueue = `workflow-test-${crypto.randomUUID()}`;
        const worker =
          backend === "postgres"
            ? await postgresJobWorker(
                orchestratorDatabase!,
                activities as unknown as Record<string, (...args: any[]) => Promise<unknown>>,
              )
            : await Worker.create({
                connection: nativeConnection,
                taskQueue,
                workflowsPath: workflowDefinitionsPath,
                activities,
              });
        const run = worker.run();
        const fire = async () => {
          attempts.length = 0;
          const handle = await sessionClient(connection).workflow.start(
            "scheduledTaskFireWorkflow",
            {
              taskQueue,
              workflowId: `scheduled-fire-${crypto.randomUUID()}`,
              args: [{ accountId, workspaceId, taskId: task.id, triggerType: "scheduled" }],
            },
          );
          await handle.result();
        };
        const review = async () => {
          await reviewScheduledTaskBlockerInventory({ db: db.db, bus });
          return (await getScheduledTask(db.db, workspaceId, task.id))!.status;
        };
        const newestRun = async () =>
          (await listScheduledTaskRuns(db.db, workspaceId, task.id))[0]!;
        try {
          // What an outage looks like here: a read that fails and works again.
          before = async (attempt) => {
            if (attempt < 3) throw new Error("synthetic outage");
          };
          await fire();
          expect(attempts).toEqual([1, 2, 3]);
          expect(await newestRun()).toMatchObject({ status: "dispatched", error: null });
          expect(await review()).toBe("active");
          before = async () => {};

          if (gone === "disconnected") {
            await disconnectConnectionIdempotently(db.db, {
              accountId,
              workspaceId,
              subjectId: f.subjectId,
              connectionId: f.connection.id,
              expectedVersion: f.connection.version,
              idempotencyKey: crypto.randomUUID(),
              metadata: { ...f.connection.metadata, disconnectedAt: new Date().toISOString() },
            });
          } else {
            await f.chooseNoRepositories();
          }
          await fire();
          expect(attempts).toEqual([1]);
          const refused = await newestRun();
          expect(refused).toMatchObject({
            status: "failed",
            error: "connection_account_unavailable",
            sessionId: null,
            admissionDiagnostic: {
              version: 1,
              reason: "selected_account_unavailable",
              accounts: [{ serverId: "github:personal", connectionId: null, reason }],
            },
          });
          expect(await review()).toBe("paused");
          expect(await review()).toBe("paused");
          expect(
            (await getScheduledTaskBlockers(db.db, workspaceId, [task.id])).get(task.id),
          ).toMatchObject({
            state: "paused",
            reason: "connection_account_unavailable",
            runId: refused.id,
          });
          expect(await listScheduledTaskRuns(db.db, workspaceId, task.id)).toHaveLength(2);
        } finally {
          worker.shutdown();
          await run;
        }
      } finally {
        await db.close();
        await shared.release();
      }
    },
    180_000,
  );

  test("a scheduled fire whose chat is cancelled before the run's bind is skipped, not failed", async () => {
    // The engine's fire workflow runs the real dispatch activity; a person
    // cancels the target chat after the run was admitted and before it is
    // bound. The occurrence is skipped as session_cancelled: the fire
    // completes, the schedule stays active and its owner is not told their
    // access changed.
    const { createControlActivities } = await import("../../apps/worker/src/activities-control");
    const { CreateScheduledTaskRequest } = await import("@opengeni/contracts");
    const { createValidatedScheduledTask } = await import("@opengeni/core");
    const dbModule = await import("@opengeni/db");
    const { spyOn } = await import("bun:test");
    const { acquireSharedTestDatabase } = await import("@opengeni/testing/shared-pg");
    const { MemoryEventBus } = await import("@opengeni/testing/fakes");
    const { testSettings } = await import("@opengeni/testing/settings");
    const shared = await acquireSharedTestDatabase("scheduled-cancelled-target-workflow");
    if (!shared) throw new Error("Real PostgreSQL is required");
    const db = dbModule.createDb(shared.appUrl);
    const requireSession = dbModule.requireSession;
    const spy = spyOn(dbModule, "requireSession");
    try {
      const settings = testSettings({ databaseUrl: shared.appUrl, sandboxBackend: "none" });
      const [account] = await shared.admin<{ id: string }[]>`
        insert into managed_accounts (name) values ('scheduled cancelled target') returning id`;
      const [workspace] = await shared.admin<{ id: string }[]>`
        insert into workspaces (account_id, name) values (${account!.id}, 'Team') returning id`;
      await shared.admin`insert into workspace_inference_controls (workspace_id, account_id)
        values (${workspace!.id}, ${account!.id})`;
      const accountId = account!.id;
      const workspaceId = workspace!.id;
      const subjectId = `api_key:${crypto.randomUUID()}`;
      const target = await dbModule.createSession(db.db, {
        accountId,
        workspaceId,
        initialMessage: "Daily brief",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        createdBy: { kind: "subject", subjectId },
      });
      const task = await createValidatedScheduledTask({
        settings,
        db: db.db,
        objectStorage: null,
        grant: {
          accountId,
          workspaceId,
          subjectId,
          principalKind: "api_key",
          permissions: [
            "workspace:read",
            "scheduled_tasks:manage",
            "scheduled_tasks:run",
            "sessions:read",
            "sessions:create",
            "sessions:control",
          ],
        },
        payload: CreateScheduledTaskRequest.parse({
          name: "Daily brief",
          schedule: { type: "calendar", hour: 7, minute: 0, timeZone: "UTC" },
          runMode: "existing_session",
          overlapPolicy: "allow_concurrent",
          targetSessionId: target.id,
          agentConfig: { prompt: "Write the brief" },
        }),
      });
      // The dispatcher reads the chat again after the run was admitted; the
      // person's cancel commits right after that read, before the bind.
      let cancelled = false;
      spy.mockImplementation(async (...args: Parameters<typeof dbModule.requireSession>) => {
        const session = await requireSession(...args);
        if (!cancelled && args[2] === target.id) {
          const [admitted] = await shared.admin<{ count: number }[]>`
              select count(*)::int as count from scheduled_task_runs
              where task_id = ${task.id}::uuid and status = 'queued'`;
          if (admitted!.count > 0) {
            cancelled = true;
            await dbModule.withWorkspaceSubjectSessionActivityRls(
              db.db,
              workspaceId,
              subjectId,
              (scoped) =>
                dbModule.mutateSessionControlInTransaction(scoped, {
                  accountId,
                  workspaceId,
                  sessionId: target.id,
                  action: "cancel",
                  actor: { type: "human", subjectId },
                  operationKey: crypto.randomUUID(),
                }),
            );
          }
        }
        return session;
      });
      const bus = new MemoryEventBus();
      const activities = createControlActivities({ db: db.db, bus, settings });
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const worker =
        backend === "postgres"
          ? await postgresJobWorker(
              orchestratorDatabase!,
              activities as unknown as Record<string, (...args: any[]) => Promise<unknown>>,
            )
          : await Worker.create({
              connection: nativeConnection,
              taskQueue,
              workflowsPath: workflowDefinitionsPath,
              activities,
            });
      const run = worker.run();
      try {
        const workflowId = `${task.temporalScheduleId}-workflow-2027-01-04T07:00:00Z`;
        const fire = await sessionClient(connection).workflow.start("scheduledTaskFireWorkflow", {
          taskQueue,
          workflowId,
          args: [{ accountId, workspaceId, taskId: task.id, triggerType: "scheduled" }],
        });
        await fire.result();
      } finally {
        worker.shutdown();
        await run;
      }
      expect(cancelled).toBe(true);
      const runs = await dbModule.listScheduledTaskRuns(db.db, workspaceId, task.id);
      expect(runs.map((entry) => ({ status: entry.status, error: entry.error }))).toEqual([
        { status: "skipped", error: "session_cancelled" },
      ]);
      // The fire itself neither pauses the schedule nor tells the owner their
      // access changed (the blocker review later handles the cancelled chat).
      expect((await dbModule.getScheduledTask(db.db, workspaceId, task.id))?.status).toBe("active");
      const notices = await shared.admin`
        select 1 from opengeni_private.inbox_items
        where source_key like ${`scheduled-task-blocker:${task.id}:%`}`;
      expect(notices.length).toBe(0);
    } finally {
      spy.mockRestore();
      await db.close();
      await shared.release();
    }
  }, 180_000);

  test(
    "workflow-wake dispatcher delegates one bounded canonical outbox sweep",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      let dispatches = 0;
      const expected = {
        claimed: 4,
        signaled: 4,
        delivered: 1,
        pendingAdmission: 2,
        unconfirmed: 1,
        pendingAdmissionBlockers: { pending_prompt_turn: 2 },
        failed: 0,
        exhaustedBatchLimit: false,
      };
      const worker = await jobWorker(nativeConnection, taskQueue, {
        runAgentTurn: async () => ({ status: "idle" }),
        dispatchSessionWorkflowWakes: async () => {
          dispatches += 1;
          return expected;
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflowWakeDispatcherWorkflow", {
          taskQueue,
          workflowId: `wake-dispatch-${crypto.randomUUID()}`,
          args: [],
        });
        expect(await handle.result()).toEqual(expected);
        expect(dispatches).toBe(1);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "workflow-wake dispatcher retries a silent attempt and retains signals without another sweep",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      let dispatches = 0;
      const dispatchAttempts: number[] = [];
      let releaseStalled!: () => void;
      const stalled = new Promise<void>((resolve) => {
        releaseStalled = resolve;
      });
      const expected = {
        claimed: 1,
        signaled: 1,
        delivered: 1,
        pendingAdmission: 0,
        unconfirmed: 0,
        pendingAdmissionBlockers: {},
        failed: 0,
        exhaustedBatchLimit: false,
      };
      const worker = await jobWorker(nativeConnection, taskQueue, {
        runAgentTurn: async () => ({ status: "idle" }),
        dispatchSessionWorkflowWakes: async () => {
          dispatches += 1;
          dispatchAttempts.push(currentActivityContext()?.info.attempt ?? 0);
          if (dispatches === 1) await stalled;
          return expected;
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflowWakeDispatcherWorkflow", {
          taskQueue,
          workflowId: `wake-dispatch-${crypto.randomUUID()}`,
          args: [],
        });
        await waitFor(() => dispatches === 1, { timeoutMs: 10_000 });
        // These signals must survive the activity timeout. No maintenance tick
        // or new producer is available to restart the workflow after failure.
        await Promise.all(Array.from({ length: 31 }, () => handle.signal("dispatchRequested")));
        // Temporal retries the silent attempt on its heartbeat timeout; the
        // Postgres job engine once pg-boss supervision (every 30 s) sees the
        // missed 15-second heartbeat.
        await resultWithin(handle, backend === "postgres" ? 75_000 : 45_000);
        expect(await handle.result()).toEqual(expected);
        expect(dispatchAttempts).toContain(2); // the silent attempt was retried
        if (backend === "postgres") {
          // Requests that arrive while a run is active queue one more run and
          // coalesce into it while it waits, so a burst that spans that run's
          // start queues one more. Every run sweeps once, the silent one twice.
          const runs = await orchestratorJobs!.runs(handle.workflowId);
          expect(runs).toBeGreaterThanOrEqual(2);
          expect(runs).toBeLessThan(1 + 31);
          expect(dispatches).toBe(runs + 1);
          return;
        }
        expect(dispatches).toBe(3); // stalled attempt, retry, coalesced new requests
        // Temporal history: no failed run, and the retry is attempt 2.
        const history = await handle.fetchHistory();
        expect(history.events?.some((event) => event.workflowExecutionFailedEventAttributes)).toBe(
          false,
        );
        const started = history.events?.filter((event) => event.activityTaskStartedEventAttributes);
        expect(
          started?.some((event) => event.activityTaskStartedEventAttributes?.attempt === 2),
        ).toBe(true);
      } finally {
        releaseStalled();
        worker.shutdown();
        await run;
      }
    },
    backend === "postgres" ? quiescenceReceiptTestTimeoutMs : temporalWorkflowTestTimeoutMs,
  );

  test(
    "workflow-wake dispatcher does not wait for blocked ancillary maintenance",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      let maintenanceStarted = false;
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const expected = {
        claimed: 1,
        signaled: 1,
        delivered: 1,
        pendingAdmission: 0,
        unconfirmed: 0,
        pendingAdmissionBlockers: {},
        failed: 0,
        exhaustedBatchLimit: false,
      };
      const worker = await jobWorker(nativeConnection, taskQueue, {
        runAgentTurn: async () => ({ status: "idle" }),
        maintainSessionWorkflowWakes: async () => {
          maintenanceStarted = true;
          await blocked;
        },
        dispatchSessionWorkflowWakes: async () => expected,
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const maintenance = await client.workflow.start("sessionWorkflowWakeMaintenanceWorkflow", {
          taskQueue,
          workflowId: `wake-maintenance-${crypto.randomUUID()}`,
          args: [],
        });
        await waitFor(() => maintenanceStarted, { timeoutMs: 10_000 });
        const dispatch = await client.workflow.start("sessionWorkflowWakeDispatcherWorkflow", {
          taskQueue,
          workflowId: `wake-dispatch-${crypto.randomUUID()}`,
          args: [],
        });
        await resultWithin(dispatch, 10_000);
        expect(await dispatch.result()).toEqual(expected);
        expect((await maintenance.describe()).status.name).toBe("RUNNING");
        release();
        await maintenance.result();
      } finally {
        release();
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "workflow-wake dispatcher carries a pending request across its history bound",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const workflowId = `wake-dispatch-${crypto.randomUUID()}`;
      const client = sessionClient(connection);
      let dispatches = 0;
      const expected = {
        claimed: 0,
        signaled: 0,
        delivered: 0,
        pendingAdmission: 0,
        unconfirmed: 0,
        pendingAdmissionBlockers: {},
        failed: 0,
        exhaustedBatchLimit: false,
      };
      const worker = await jobWorker(nativeConnection, taskQueue, {
        runAgentTurn: async () => ({ status: "idle" }),
        dispatchSessionWorkflowWakes: async () => {
          dispatches += 1;
          if (dispatches <= 50)
            await client.workflow.getHandle(workflowId).signal("dispatchRequested");
          return expected;
        },
      });
      const run = worker.run();
      try {
        const handle = await client.workflow.start("sessionWorkflowWakeDispatcherWorkflow", {
          taskQueue,
          workflowId,
          args: [],
        });
        await resultWithin(handle, 30_000);
        expect(await handle.result()).toEqual(expected);
        expect(dispatches).toBe(51);
        // Temporal history: the bound is a continue-as-new.
        if (backend !== "temporal") return;
        const history = await client.workflow
          .getHandle(workflowId, handle.firstExecutionRunId)
          .fetchHistory();
        expect(
          history.events?.some((event) => event.workflowExecutionContinuedAsNewEventAttributes),
        ).toBe(true);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  temporalOnlyTest(
    "workflow-wake dispatcher replays frozen pre-upgrade histories including the old completion boundary",
    async () => {
      const legacyPath = new URL(
        "../../apps/worker/test/fixtures/legacy-workflow-wake.ts",
        import.meta.url,
      ).pathname;
      const client = sessionClient(connection);
      const expected = {
        claimed: 1,
        signaled: 1,
        delivered: 1,
        pendingAdmission: 0,
        unconfirmed: 0,
        pendingAdmissionBlockers: {},
        failed: 0,
        exhaustedBatchLimit: false,
      };
      for (const scenario of ["completed", "history-boundary", "failed", "in-flight"] as const) {
        const taskQueue = `wake-upgrade-${scenario}-${crypto.randomUUID()}`;
        const workflowId = `wake-upgrade-${scenario}-${crypto.randomUUID()}`;
        let dispatches = 0;
        let release!: () => void;
        const blocked = new Promise<void>((resolve) => {
          release = resolve;
        });
        const worker = await Worker.create({
          connection: nativeConnection,
          namespace: "default",
          taskQueue,
          workflowsPath: legacyPath,
          activities: {
            dispatchSessionWorkflowWakes: async () => {
              dispatches += 1;
              if (scenario === "failed") throw new Error("legacy dispatch failed");
              if (scenario === "in-flight" && dispatches === 1) await blocked;
              if (scenario === "history-boundary") {
                await client.workflow.getHandle(workflowId).signal("dispatchRequested");
              }
              return expected;
            },
          },
        });
        const run = worker.run();
        try {
          const handle = await client.workflow.start("sessionWorkflowWakeDispatcherWorkflow", {
            taskQueue,
            workflowId,
            args: [],
          });
          if (scenario === "in-flight") {
            await waitFor(() => dispatches === 1, { timeoutMs: 10_000 });
            await Promise.all(Array.from({ length: 31 }, () => handle.signal("dispatchRequested")));
          } else if (scenario === "failed") {
            await expect(handle.result()).rejects.toThrow();
          } else {
            expect(await handle.result()).toEqual(expected);
          }
          const history = await handle.fetchHistory();
          const scheduled = history.events?.find(
            (event) => event.activityTaskScheduledEventAttributes,
          )?.activityTaskScheduledEventAttributes;
          expect(Number(scheduled?.startToCloseTimeout?.seconds)).toBe(300);
          expect(
            scheduled?.heartbeatTimeout?.seconds == null ||
              Number(scheduled.heartbeatTimeout.seconds) === 0,
          ).toBe(true);
          expect(scheduled?.retryPolicy?.maximumAttempts).toBe(1);
          if (scenario === "history-boundary") {
            expect(dispatches).toBe(50);
            expect(
              history.events?.some((event) => event.workflowExecutionCompletedEventAttributes),
            ).toBe(true);
          }
          if (scenario === "in-flight") {
            expect(
              history.events?.filter((event) => event.workflowExecutionSignaledEventAttributes),
            ).toHaveLength(31);
            expect(
              history.events?.some((event) => event.activityTaskCompletedEventAttributes),
            ).toBe(false);
          }
          // Real old-server history, current production workflow bundle; not a
          // mocked workflow runtime or a history recorded with the new options.
          await Worker.runReplayHistory(
            { workflowsPath: workflowDefinitionsPath },
            history,
            workflowId,
          );
          if (scenario === "in-flight") {
            release();
            await handle.result();
          }
        } finally {
          release();
          worker.shutdown();
          await run;
        }
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "scheduled task fire workflow delegates reusable delivery to the activity",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const dispatches: unknown[] = [];
      const sessionId = crypto.randomUUID();
      const workflowId = `session-${sessionId}`;
      const triggerEventId = crypto.randomUUID();
      const agentRunUsageIdempotencyKey = `test:scheduled-manual:${crypto.randomUUID()}`;
      const initiator = { kind: "subject" as const, subjectId: crypto.randomUUID() };
      const worker = await jobWorker(nativeConnection, taskQueue, {
        runAgentTurn: async () => ({ status: "idle" }),
        dispatchScheduledTaskRun: async (input: unknown) => {
          dispatches.push(input);
          return {
            action: "signal",
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            sessionId,
            triggerEventId,
            workflowId,
            workflowWakeRevision: 1,
          };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const fire = await client.workflow.start("scheduledTaskFireWorkflow", {
          taskQueue,
          workflowId: `scheduled-fire-${crypto.randomUUID()}`,
          args: [
            {
              ...scope,
              taskId: crypto.randomUUID(),
              triggerType: "manual",
              agentRunUsageIdempotencyKey,
              initiator,
            },
          ],
        });
        await fire.result();
        expect(dispatches).toHaveLength(1);
        expect(dispatches[0]).toMatchObject({
          workspaceId: scope.workspaceId,
          triggerType: "manual",
          agentRunUsageIdempotencyKey,
          initiator,
        });
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "coalesces duplicate capacity signals into one same-turn redispatch",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `session-${sessionId}`;
      const queuedTurns = [queuedTurn("event-1")];
      const attempts: Array<{ attemptId: string; turnId: string }> = [];
      const reconciliations: Array<{ cause: string }> = [];
      const waiter = {
        waiterId: crypto.randomUUID(),
        generation: 1,
        nextCheckAt: new Date(Date.now() + 60_000).toISOString(),
        wakeRevision: 1,
      };
      const durableWake = durableCapacityWake(waiter);
      let resumed = false;
      const originalTurnId = queuedTurns[0]!.id;
      // The reconciliation holds until the duplicate has been delivered, so
      // every wake reaches an open workflow instead of racing the turn that
      // the first wake resumes to completion.
      let releaseReconciliation = () => {};
      const duplicateDelivered = new Promise<void>((resolve) => {
        releaseReconciliation = resolve;
      });
      const admission = createTurnAdmission(queuedTurns, async (input, turn) => {
        attempts.push({ attemptId: input.attemptId, turnId: turn.id });
        return attempts.length === 1
          ? { status: "waiting_capacity", capacityWait: waiter }
          : { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        peekSessionWork: durableWake.peek(admission.activities.peekSessionWork),
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
        getCodexCapacityWait: async () => (resumed ? null : waiter),
        reconcileCodexCapacityWait: async (input: { cause: string }) => {
          reconciliations.push(input);
          await duplicateDelivered;
          durableWake.observe();
          if (!resumed) {
            resumed = true;
            admission.resumeCapacity();
            return { action: "resumed" };
          }
          return { action: "stale" };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...scope, sessionId, initialEventId: "event-1", ...noCapacityWakeJitter }],
        });
        await waitFor(() => attempts.length === 1);
        // Signal until the workflow has entered its durable wait, then send a
        // duplicate while that wake's reconciliation is still running. The
        // row-locked activity is the sole enqueue writer.
        for (let attempt = 0; attempt < 20 && reconciliations.length === 0; attempt += 1) {
          await durableWake.signal(handle, waiter.wakeRevision + attempt + 1);
          await Bun.sleep(25);
        }
        await waitFor(() => reconciliations.length === 1);
        await durableWake.signal(handle, waiter.wakeRevision + 100);
        releaseReconciliation();
        await handle.result();
        expect(attempts).toHaveLength(2);
        expect(attempts.map((attempt) => attempt.turnId)).toEqual([originalTurnId, originalTurnId]);
        expect(new Set(attempts.map((attempt) => attempt.attemptId)).size).toBe(2);
        expect(queuedTurns).toHaveLength(0);
        expect(reconciliations).toHaveLength(1);
        // The parked turn sleeps in a fresh run: the wake reaches it as the
        // typed signal, or as the durable revision its peek reads when the
        // signal raced the continue-as-new boundary.
        expect(["signal", "timer"]).toContain(reconciliations[0]?.cause);
      } finally {
        releaseReconciliation();
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "spreads a capacity wake by a bounded replay-safe jitter",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `session-${sessionId}`;
      const queuedTurns = [queuedTurn("event-1")];
      const attempts: Array<{ attemptId: string; turnId: string }> = [];
      const reconciledAt: number[] = [];
      const jitterCeilingMs = 1_500;
      const waiter = {
        waiterId: crypto.randomUUID(),
        generation: 1,
        nextCheckAt: new Date(Date.now() + 60_000).toISOString(),
        wakeRevision: 1,
      };
      const durableWake = durableCapacityWake(waiter);
      let resumed = false;
      const admission = createTurnAdmission(queuedTurns, async (input, turn) => {
        attempts.push({ attemptId: input.attemptId, turnId: turn.id });
        return attempts.length === 1
          ? { status: "waiting_capacity", capacityWait: waiter }
          : { status: "idle" };
      });
      // Temporal takes the ceiling from a test-only workflow input; the
      // Postgres coordinator from its configuration (same jitter function).
      const worker = await testWorker(
        nativeConnection,
        taskQueue,
        {
          ...admission.activities,
          peekSessionWork: durableWake.peek(admission.activities.peekSessionWork),
          markSessionIdle: async () => undefined,
          failSessionAttempt: async () => undefined,
          settleSessionInterruptions: async () => ({
            action: "continue" as const,
          }),
          getCodexCapacityWait: async () => (resumed ? null : waiter),
          reconcileCodexCapacityWait: async () => {
            reconciledAt.push(Date.now());
            durableWake.observe();
            resumed = true;
            admission.resumeCapacity();
            return { action: "resumed" };
          },
        },
        { capacityWakeJitterMaxMs: jitterCeilingMs },
      );
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [
            {
              ...scope,
              sessionId,
              initialEventId: "event-1",
              capacityWakeJitterMaxMs: jitterCeilingMs,
            },
          ],
        });
        await waitFor(() => attempts.length === 1);
        const firstSignalAt = Date.now();
        // Repeated wakes during the pause must neither cut it short nor
        // produce a second reconciliation. Once the pause has ended (a short
        // draw) the session may finish and close before the next wake.
        for (let attempt = 0; attempt < 10 && reconciledAt.length === 0; attempt += 1) {
          try {
            await durableWake.signal(handle, waiter.wakeRevision + attempt + 1);
          } catch (error) {
            if (reconciledAt.length === 0) throw error;
            break;
          }
          await Bun.sleep(25);
        }
        await handle.result();
        expect(reconciledAt).toHaveLength(1);
        expect(attempts).toHaveLength(2);
        // Bounded by the ceiling plus scheduling slack for a loaded runner.
        expect(reconciledAt[0]! - firstSignalAt).toBeLessThan(jitterCeilingMs + 10_000);
        // The jitter path is patch-gated so pre-change histories replay with
        // their original commands; a live run records the marker.
        // The Postgres orchestrator keeps no workflow history to inspect or replay.
        if (backend === "temporal") {
          const histories = await allRunHistories(client, workflowId);
          const markerPayloadText = histories
            .flatMap((history) => history.events ?? [])
            .map((event) => event.markerRecordedEventAttributes)
            .filter((marker) => marker != null)
            .flatMap((marker) =>
              Object.values(marker!.details ?? {}).flatMap((payloads) =>
                (payloads.payloads ?? []).map((payload) =>
                  Buffer.from(payload.data ?? new Uint8Array()).toString("utf8"),
                ),
              ),
            );
          expect(
            markerPayloadText.some((text) => text.includes("session-capacity-wake-jitter-v1")),
          ).toBe(true);
          for (const [index, history] of histories.entries()) {
            await Worker.runReplayHistory(
              { workflowsPath: workflowDefinitionsPath },
              history,
              `${workflowId}-${index}`,
            );
          }
        }
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "spreads a fired reset timer and an already-due waiter with replay-safe history",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `session-${sessionId}`;
      const queuedTurns = [queuedTurn("event-1")];
      const attempts: Array<{ attemptId: string; turnId: string }> = [];
      const causes: string[] = [];
      const jitterCeilingMs = 1_500;
      const baseTimerMs = 300;
      const waiter = {
        waiterId: crypto.randomUUID(),
        generation: 1,
        nextCheckAt: new Date(Date.now() + 60_000).toISOString(),
        wakeRevision: 1,
      };
      let current: typeof waiter | null = null;
      const admission = createTurnAdmission(queuedTurns, async (input, turn) => {
        attempts.push({ attemptId: input.attemptId, turnId: turn.id });
        if (attempts.length > 1) return { status: "idle" };
        // The reset deadline is set at commit time so the first wait is a real
        // timer rather than an already-due waiter.
        current = { ...waiter, nextCheckAt: new Date(Date.now() + baseTimerMs).toISOString() };
        return { status: "waiting_capacity", capacityWait: current };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
        getCodexCapacityWait: async () => current,
        reconcileCodexCapacityWait: async (input: { cause: string }) => {
          causes.push(input.cause);
          if (causes.length === 1) {
            // Still exhausted, and the next check is already due: the loop must
            // spread it instead of reconciling again immediately.
            current = {
              ...waiter,
              generation: 2,
              nextCheckAt: new Date(0).toISOString(),
              wakeRevision: 2,
            };
            return { action: "waiting", ...current };
          }
          current = null;
          admission.resumeCapacity();
          return { action: "resumed" };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [
            {
              ...scope,
              sessionId,
              initialEventId: "event-1",
              capacityWakeJitterMaxMs: jitterCeilingMs,
            },
          ],
        });
        await handle.result();
        expect(causes).toEqual(["timer", "timer"]);
        expect(attempts).toHaveLength(2);
        // The Postgres orchestrator keeps no workflow history to inspect or replay.
        if (backend === "temporal") {
          const history = await handle.fetchHistory();
          const timerMs = (history.events ?? [])
            .map((event) => event.timerStartedEventAttributes?.startToFireTimeout)
            .filter((timeout) => timeout != null)
            .map((timeout) => Number(timeout!.seconds ?? 0) * 1_000 + (timeout!.nanos ?? 0) / 1e6);
          // The reset timer keeps its own deadline and each spread is a separate
          // bounded timer (a zero draw creates none), so bound them rather than
          // count them. Normal idle completion must not add a grace timer.
          expect(timerMs.length).toBeGreaterThanOrEqual(1);
          expect(timerMs.length).toBeLessThanOrEqual(3);
          for (const duration of timerMs) {
            expect(duration).toBeLessThanOrEqual(Math.max(baseTimerMs, jitterCeilingMs));
          }
          expect(patchIds(history)).toContain("session-capacity-wake-jitter-v1");
          await Worker.runReplayHistory(
            { workflowsPath: workflowDefinitionsPath },
            history,
            workflowId,
          );
        }
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "does not lose a capacity signal buffered before the waiter activity returns",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `session-${sessionId}`;
      const queuedTurns = [queuedTurn("event-1")];
      const attempts: Array<{ attemptId: string; turnId: string }> = [];
      const reconciliationCauses: string[] = [];
      const waiter = {
        waiterId: crypto.randomUUID(),
        generation: 2,
        nextCheckAt: new Date(Date.now() + 60_000).toISOString(),
        wakeRevision: 5,
      };
      let releaseFirstRun!: () => void;
      const firstRunBlocked = new Promise<void>((resolve) => {
        releaseFirstRun = resolve;
      });
      const originalTurnId = queuedTurns[0]!.id;
      const admission = createTurnAdmission(queuedTurns, async (input, turn) => {
        attempts.push({ attemptId: input.attemptId, turnId: turn.id });
        if (attempts.length === 1) {
          await firstRunBlocked;
          return { status: "waiting_capacity", capacityWait: waiter };
        }
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
        getCodexCapacityWait: async () => waiter,
        reconcileCodexCapacityWait: async (input: { cause: string }) => {
          reconciliationCauses.push(input.cause);
          admission.resumeCapacity();
          return { action: "resumed" };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...scope, sessionId, initialEventId: "event-1", ...noCapacityWakeJitter }],
        });
        await waitFor(() => attempts.length === 1);
        await handle.signal("codexCapacityChanged", waiter.wakeRevision + 1);
        releaseFirstRun();
        await handle.result();
        expect(reconciliationCauses).toEqual(["signal"]);
        expect(attempts).toHaveLength(2);
        expect(attempts.map((attempt) => attempt.turnId)).toEqual([originalTurnId, originalTurnId]);
        expect(new Set(attempts.map((attempt) => attempt.attemptId)).size).toBe(2);
        expect(queuedTurns).toHaveLength(0);
      } finally {
        releaseFirstRun();
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "recovers the same turn when the waiter commits but the activity result is lost",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `session-${sessionId}`;
      const queuedTurns = [queuedTurn("event-1")];
      const originalTurnId = queuedTurns[0]!.id;
      const attempts: Array<{ attemptId: string; turnId: string }> = [];
      const waiter = {
        waiterId: crypto.randomUUID(),
        generation: 4,
        nextCheckAt: new Date(Date.now() + 60_000).toISOString(),
        wakeRevision: 9,
      };
      const durableWake = durableCapacityWake(waiter);
      let waiterReads = 0;
      let resumed = false;
      let failSessionCalls = 0;
      let admission!: ReturnType<typeof createTurnAdmission>;
      admission = createTurnAdmission(queuedTurns, async (input, turn) => {
        attempts.push({ attemptId: input.attemptId, turnId: turn.id });
        if (attempts.length === 1) {
          // Simulate Postgres committing the waiter/attempt closure before the
          // activity completion is lost on the worker/Temporal transport seam.
          admission.commitCapacityWait(waiter);
          throw new Error("simulated activity result loss after waiter commit");
        }
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        peekSessionWork: durableWake.peek(admission.activities.peekSessionWork),
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => {
          failSessionCalls += 1;
        },
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
        getCodexCapacityWait: async () => {
          waiterReads += 1;
          return resumed ? null : waiter;
        },
        reconcileCodexCapacityWait: async () => {
          durableWake.observe();
          resumed = true;
          admission.resumeCapacity();
          return { action: "resumed" };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...scope, sessionId, initialEventId: "event-1", ...noCapacityWakeJitter }],
        });
        await waitFor(() => waiterReads === 1);
        await durableWake.signal(handle, waiter.wakeRevision + 1);
        await handle.result();
        expect(failSessionCalls).toBe(0);
        expect(attempts).toHaveLength(2);
        expect(attempts.map((attempt) => attempt.turnId)).toEqual([originalTurnId, originalTurnId]);
        expect(new Set(attempts.map((attempt) => attempt.attemptId)).size).toBe(2);
        expect(queuedTurns).toHaveLength(0);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "Pause exits a capacity waiter and Resume reconstructs the same turn",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `session-${sessionId}`;
      const queuedTurns = [queuedTurn("event-1")];
      const originalTurnId = queuedTurns[0]!.id;
      const attempts: Array<{ attemptId: string; turnId: string }> = [];
      const waiter = {
        waiterId: crypto.randomUUID(),
        generation: 5,
        nextCheckAt: new Date(Date.now() + 60_000).toISOString(),
        wakeRevision: 12,
      };
      let reconciliations = 0;
      let resumed = false;
      const idleMarks: unknown[] = [];
      const admission = createTurnAdmission(queuedTurns, async (input, turn) => {
        attempts.push({ attemptId: input.attemptId, turnId: turn.id });
        return attempts.length === 1
          ? { status: "waiting_capacity", capacityWait: waiter }
          : { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async (input: unknown) => {
          idleMarks.push(input);
        },
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
        getCodexCapacityWait: async () => (resumed ? null : waiter),
        reconcileCodexCapacityWait: async () => {
          reconciliations += 1;
          if (!resumed) {
            admission.resumeCapacity();
            resumed = true;
            return { action: "resumed" };
          }
          return { action: "stale" };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const firstHandle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...scope, sessionId, initialEventId: "event-1", ...noCapacityWakeJitter }],
        });
        await waitFor(() => attempts.length === 1);
        admission.pauseControl();
        await firstHandle.signal("sessionControl");
        await firstHandle.result();
        expect(attempts).toHaveLength(1);
        expect(reconciliations).toBe(0);
        expect(idleMarks).toHaveLength(1);

        admission.resumeControl();
        const resumedHandle = await client.workflow.signalWithStart("sessionWorkflow", {
          taskQueue,
          workflowId,
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [{ ...scope, sessionId, ...noCapacityWakeJitter }],
          signal: "queueChanged",
        });
        for (let attempt = 0; attempt < 20; attempt += 1) {
          if (reconciliations > 0) break;
          await resumedHandle.signal("codexCapacityChanged", waiter.wakeRevision + attempt + 1);
          await Bun.sleep(25);
        }
        await resumedHandle.result();
        expect(reconciliations).toBe(1);
        expect(attempts).toHaveLength(2);
        expect(attempts.map((attempt) => attempt.turnId)).toEqual([originalTurnId, originalTurnId]);
        expect(new Set(attempts.map((attempt) => attempt.attemptId)).size).toBe(2);
        expect(queuedTurns).toHaveLength(0);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    continueAsNewTestTimeoutMs,
  );

  test(
    "reconstructs a capacity timer across continue-as-new without goal polling",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `session-${sessionId}`;
      const queuedTurns = [queuedTurn("event-1")];
      const attempts: Array<{ attemptId: string; turnId: string }> = [];
      const goalChecksAtReconciliation: number[] = [];
      let reconciliations = 0;
      let resumed = false;
      const waiter = {
        waiterId: crypto.randomUUID(),
        generation: 7,
        nextCheckAt: new Date(0).toISOString(),
        wakeRevision: 3,
      };
      const originalTurnId = queuedTurns[0]!.id;
      const admission = createTurnAdmission(queuedTurns, async (input, turn) => {
        attempts.push({ attemptId: input.attemptId, turnId: turn.id });
        return attempts.length === 1
          ? { status: "waiting_capacity", capacityWait: waiter }
          : { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
        maybeContinueGoal: async () => {
          goalChecksAtReconciliation.push(reconciliations);
          return { action: "none" };
        },
        getCodexCapacityWait: async () => (resumed ? null : waiter),
        reconcileCodexCapacityWait: async () => {
          reconciliations += 1;
          if (reconciliations === 1) {
            return { action: "waiting", ...waiter };
          }
          resumed = true;
          admission.resumeCapacity();
          return { action: "resumed" };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [
            {
              ...scope,
              sessionId,
              initialEventId: "event-1",
              maxCapacityChecksPerRun: 1,
              ...noCapacityWakeJitter,
            },
          ],
        });
        await handle.result();
        expect(attempts).toHaveLength(2);
        expect(attempts.map((attempt) => attempt.turnId)).toEqual([originalTurnId, originalTurnId]);
        expect(new Set(attempts.map((attempt) => attempt.attemptId)).size).toBe(2);
        expect(queuedTurns).toHaveLength(0);
        expect(reconciliations).toBe(2);
        expect(goalChecksAtReconciliation).toEqual([2]);

        // Temporal history: the timer is rebuilt from the continued input.
        if (backend !== "temporal") return;
        const firstRun = client.workflow.getHandle(workflowId, handle.firstExecutionRunId);
        const history = await firstRun.fetchHistory();
        const continuedEvent = (history.events ?? []).find(
          (event) => event.workflowExecutionContinuedAsNewEventAttributes != null,
        );
        expect(continuedEvent).toBeDefined();
        expect(decodeContinuedInput(continuedEvent)).toEqual({
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          sessionId,
          maxCapacityChecksPerRun: 1,
          ...noCapacityWakeJitter,
        });
      } finally {
        worker.shutdown();
        await run;
      }
    },
    continueAsNewTestTimeoutMs,
  );

  test(
    "SUB-WAIT-03: a parked capacity waiter checks in one short run until its history is long, and a capacity change still wakes it at once",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `session-${sessionId}`;
      const queuedTurns = [queuedTurn("event-1")];
      const attempts: Array<{ attemptId: string; turnId: string; at: number }> = [];
      // Enough checks for several bounded runs. Check `raceCheck` reads the
      // waiter just before capacity changes, so its signal lands while that
      // check is in flight. The last waiting check sleeps for an hour, so only
      // the capacity signal sent during that sleep can end the wait in time.
      const waitingChecks = 40;
      const raceCheck = 10;
      const checks: Array<{ cause: string; at: number }> = [];
      let resumed = false;
      const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
      // The durable waiter row: each waiting check moves its next check.
      const waiter = { waiterId: "waiter-1", generation: 5, nextCheckAt: inMs(0), wakeRevision: 2 };
      const durableWake = durableCapacityWake(waiter);
      let signalCapacity: (revision: number) => Promise<void> = async () => {
        throw new Error("workflow not started");
      };
      const originalTurnId = queuedTurns[0]!.id;
      const admission = createTurnAdmission(queuedTurns, async (input, turn) => {
        attempts.push({ attemptId: input.attemptId, turnId: turn.id, at: Date.now() });
        // The first check is far enough out that the parking run always sleeps.
        if (attempts.length === 1) waiter.nextCheckAt = inMs(3_000);
        return attempts.length === 1
          ? { status: "waiting_capacity", capacityWait: { ...waiter } }
          : { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        peekSessionWork: durableWake.peek(async () => {
          const peek = await admission.activities.peekSessionWork();
          return peek.kind === "capacity-wait"
            ? ({ kind: "capacity-wait", ref: { ...waiter } } as const)
            : peek;
        }),
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
        getCodexCapacityWait: async () => (resumed ? null : { ...waiter }),
        reconcileCodexCapacityWait: async (input: { cause: string }) => {
          checks.push({ cause: input.cause, at: Date.now() });
          const check = checks.length;
          if (check === raceCheck) {
            // This check read the waiter before the capacity change committed.
            await signalCapacity(3);
            waiter.nextCheckAt = inMs(3_600_000);
            return { action: "waiting", ...waiter };
          }
          durableWake.observe();
          if (check <= waitingChecks + 1) {
            waiter.nextCheckAt = inMs(check <= waitingChecks ? 500 : 3_600_000);
            return { action: "waiting", ...waiter };
          }
          resumed = true;
          admission.resumeCapacity();
          return { action: "resumed" };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...scope, sessionId, initialEventId: "event-1", ...noCapacityWakeJitter }],
        });
        signalCapacity = (revision) => durableWake.signal(handle, revision);
        await waitFor(() => checks.length === waitingChecks + 1, { timeoutMs: 180_000 });
        // Let the run arm its hour-long timer, then change capacity.
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        const wokenAt = Date.now();
        await signalCapacity(4);
        await resultWithin(handle, staleWaitFailFastMs);
        const raceWakeMs = checks[raceCheck]!.at - checks[raceCheck - 1]!.at;
        const wakeToDispatchMs = attempts[1]!.at - wokenAt;
        if (process.env.OPENGENI_CAPACITY_WAIT_MEASURE === "1") {
          console.log(
            "capacity-wait measurement",
            JSON.stringify({ checks: checks.length, raceWakeMs, wakeToDispatchMs }),
          );
        }
        expect(attempts.map((attempt) => attempt.turnId)).toEqual([originalTurnId, originalTurnId]);
        expect(checks).toHaveLength(waitingChecks + 2);
        // A signal that lands during a check triggers the next check at once,
        // in the same run, and so does a signal during the hour-long sleep.
        // (The Postgres orchestrator parks that sleep instead; the signal
        // re-claims the loop and its durable peek finds the wake already due.)
        expect(checks[raceCheck]!.cause).toBe("signal");
        expect(raceWakeMs).toBeLessThan(5_000);
        expect(checks.at(-1)!.cause).toBe(backend === "temporal" ? "signal" : "timer");
        expect(wakeToDispatchMs).toBeLessThan(5_000);

        // The run that dispatched the parking turn continues as new instead
        // of sleeping. Later runs check many times each and continue as new
        // only once their history reaches the bound, so the number of runs
        // follows history size, not the number of checks.
        // The Postgres orchestrator keeps no workflow history to inspect or replay.
        if (backend !== "temporal") return;
        const histories = await continuedRunHistories(
          client,
          workflowId,
          handle.firstExecutionRunId,
        );
        const count = (history: (typeof histories)[number], type: string) =>
          (history.events ?? []).filter(
            (event) =>
              (type === "timer" && event.timerStartedEventAttributes != null) ||
              (type === "check" &&
                event.activityTaskScheduledEventAttributes?.activityType?.name ===
                  "reconcileCodexCapacityWait") ||
              (type === "continued" &&
                event.workflowExecutionContinuedAsNewEventAttributes != null),
          ).length;
        const [parking, ...later] = histories;
        if (process.env.OPENGENI_CAPACITY_WAIT_MEASURE === "1") {
          console.log(
            "capacity-wait history",
            JSON.stringify({
              runs: histories.length,
              checksPerRun: histories.map((history) => count(history, "check")),
              timersPerRun: histories.map((history) => count(history, "timer")),
              eventsPerRun: histories.map((history) => history.events?.length ?? 0),
            }),
          );
        }
        expect(patchIds(parking!)).toContain("session-capacity-wait-bounded-run-v1");
        expect(patchIds(parking!)).not.toContain("session-capacity-wait-fresh-run-v1");
        expect(count(parking!, "timer")).toBe(0);
        expect(count(parking!, "check")).toBe(0);
        expect(count(parking!, "continued")).toBe(1);
        expect(later.map((history) => count(history, "check")).reduce((a, b) => a + b)).toBe(
          waitingChecks + 2,
        );
        // At least an order of magnitude fewer runs than checks.
        expect(later.length).toBeLessThanOrEqual(Math.ceil((waitingChecks + 2) / 10));
        // Every run but the last continued as new once its history reached
        // the bound, one check past it at most (timer, check and their tasks).
        // The last run also holds the resumed turn.
        for (const history of later.slice(0, -1)) {
          const events = history.events?.length ?? 0;
          expect(count(history, "continued")).toBe(1);
          expect(events).toBeGreaterThanOrEqual(CAPACITY_WAIT_RUN_HISTORY_EVENTS);
          expect(events).toBeLessThan(CAPACITY_WAIT_RUN_HISTORY_EVENTS + 40);
        }
        expect(count(later.at(-1)!, "continued")).toBe(0);
        for (const [index, history] of histories.entries()) {
          await Worker.runReplayHistory(
            { workflowsPath: workflowDefinitionsPath },
            history,
            `${workflowId}-${index}`,
          );
        }
      } finally {
        worker.shutdown();
        await run;
      }
    },
    continueAsNewTestTimeoutMs,
  );

  temporalOnlyTest(
    "replays capacity-wait runs recorded before bounded runs, each continuing as new after its check",
    async () => {
      // Recorded with the fresh-run patch alone: the run that parked the turn
      // and one check run. Each carries the fresh-run marker right before its
      // continue-as-new, so the current workflow must take the same branch.
      const recorded = (await Bun.file(
        new URL("./fixtures/capacity-wait-fresh-run-histories.json", import.meta.url),
      ).json()) as {
        workflowId: string;
        runs: Array<{ name: string; history: { events: unknown[] } }>;
      };
      expect(recorded.runs.map((run) => run.name)).toEqual(["parking", "check"]);
      for (const run of recorded.runs) {
        expect(patchIds(run.history as Parameters<typeof patchIds>[0])).toContain(
          "session-capacity-wait-fresh-run-v1",
        );
        await Worker.runReplayHistory(
          { workflowsPath: workflowDefinitionsPath },
          run.history,
          recorded.workflowId,
        );
      }
    },
    temporalWorkflowTestTimeoutMs,
  );

  test(
    "keeps a durable capacity wait alive across worker replacement",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `session-${sessionId}`;
      const queuedTurns = [queuedTurn("event-1")];
      const attempts: Array<{ attemptId: string; turnId: string }> = [];
      const waiter = {
        waiterId: crypto.randomUUID(),
        generation: 11,
        nextCheckAt: new Date(Date.now() + 60_000).toISOString(),
        wakeRevision: 4,
      };
      let resumed = false;
      let reconciliations = 0;
      const originalTurnId = queuedTurns[0]!.id;
      const admission = createTurnAdmission(queuedTurns, async (input, turn) => {
        attempts.push({ attemptId: input.attemptId, turnId: turn.id });
        return attempts.length === 1
          ? { status: "waiting_capacity", capacityWait: waiter }
          : { status: "idle" };
      });
      const activities = {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
        getCodexCapacityWait: async () => (resumed ? null : waiter),
        reconcileCodexCapacityWait: async () => {
          reconciliations += 1;
          resumed = true;
          admission.resumeCapacity();
          return { action: "resumed" };
        },
      };
      const firstWorker = await testWorker(nativeConnection, taskQueue, activities);
      const firstRun = firstWorker.run();
      const client = sessionClient(connection);
      const handle = await client.workflow.start("sessionWorkflow", {
        taskQueue,
        workflowId,
        args: [{ ...scope, sessionId, initialEventId: "event-1", ...noCapacityWakeJitter }],
      });
      await waitFor(() => attempts.length === 1);
      await Bun.sleep(100);
      firstWorker.shutdown();
      await firstRun;

      const replacement = await testWorker(nativeConnection, taskQueue, activities);
      const replacementRun = replacement.run();
      try {
        for (let attempt = 0; attempt < 20; attempt += 1) {
          if (reconciliations !== 0) break;
          await handle.signal("codexCapacityChanged", waiter.wakeRevision + attempt + 1);
          await Bun.sleep(25);
        }
        await handle.result();
        expect(attempts).toHaveLength(2);
        expect(attempts.map((attempt) => attempt.turnId)).toEqual([originalTurnId, originalTurnId]);
        expect(new Set(attempts.map((attempt) => attempt.attemptId)).size).toBe(2);
        expect(queuedTurns).toHaveLength(0);
        expect(reconciliations).toBe(1);
      } finally {
        replacement.shutdown();
        await replacementRun;
      }
    },
    continueAsNewTestTimeoutMs,
  );

  test(
    "continues-as-new at the turn boundary, carrying state and stranding no queued turn",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `session-${sessionId}`;
      // Two turns sit in the (Postgres-backed) queue up front; the per-run
      // backstop is 1, so the workflow continues-as-new after each turn. The
      // SECOND turn can only be dispatched by the SECOND run — proving the
      // continueAsNew boundary strands nothing and the fresh run re-claims from
      // the durable queue rather than a replayed seed event.
      const queuedTurns = [queuedTurn("event-1"), queuedTurn("event-2")];
      const runs: string[] = [];
      const goalChecks: unknown[] = [];
      const admission = createTurnAdmission(queuedTurns, async (_input, turn) => {
        runs.push(turn.triggerEventId);
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
        maybeContinueGoal: async (input: unknown) => {
          goalChecks.push(input);
          return { action: "none" };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [
            {
              ...scope,
              sessionId,
              initialEventId: "event-1",
              maxTurnsPerRun: 1,
            },
          ],
        });
        // The handle follows the continueAsNew chain: it resolves only when the
        // FINAL run completes (idle, after both turns drained).
        await handle.result();
        // Both turns ran exactly once, in order, across the continueAsNew split.
        expect(runs).toEqual(["event-1", "event-2"]);

        // Temporal history from here on; the Postgres loop has no runs to split.
        if (backend !== "temporal") return;
        // The first run ended by continuing-as-new (history overflow guard), and
        // the continuation carried the self-contained input forward (same scope
        // and sessionId, and the propagated backstop) with NO initialEventId —
        // the new run claims from the queue, it does not replay a seed event.
        const firstRun = client.workflow.getHandle(workflowId, handle.firstExecutionRunId);
        const history = await firstRun.fetchHistory();
        const continuedEvent = (history.events ?? []).find(
          (event) => event.workflowExecutionContinuedAsNewEventAttributes != null,
        );
        expect(continuedEvent).toBeDefined();
        const continuedInput = decodeContinuedInput(continuedEvent);
        expect(continuedInput).toEqual({
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          sessionId,
          maxTurnsPerRun: 1,
        });
        expect(continuedInput.initialEventId).toBeUndefined();
      } finally {
        worker.shutdown();
        await run;
      }
    },
    continueAsNewTestTimeoutMs,
  );

  test(
    "continues an armed goal exactly once after a continue-as-new boundary",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `session-${sessionId}`;
      const queuedTurns = [queuedTurn("event-1")];
      const runs: string[] = [];
      let goalChecks = 0;
      let continuations = 0;
      const admission = createTurnAdmission(queuedTurns, async (_input, turn) => {
        runs.push(turn.triggerEventId);
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({ action: "continue" as const }),
        maybeContinueGoal: async () => {
          goalChecks += 1;
          if (continuations === 0) {
            continuations += 1;
            queuedTurns.push(queuedTurn("goal-after-continue-as-new"));
            return { action: "continue" as const };
          }
          return { action: "none" as const };
        },
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ ...scope, sessionId, initialEventId: "event-1", maxTurnsPerRun: 1 }],
        });
        await handle.result();
        expect(runs).toEqual(["event-1", "goal-after-continue-as-new"]);
        expect(continuations).toBe(1);
        // maxTurnsPerRun=1 forces another continue-as-new after the goal turn;
        // the final idle run may re-evaluate the now-observed obligation, but
        // it must not materialize another continuation.
        expect(goalChecks).toBe(2);

        // Temporal history: the first run continued-as-new.
        if (backend !== "temporal") return;
        const firstRun = client.workflow.getHandle(workflowId, handle.firstExecutionRunId);
        const history = await firstRun.fetchHistory();
        const continuedEvent = (history.events ?? []).find(
          (event) => event.workflowExecutionContinuedAsNewEventAttributes != null,
        );
        expect(continuedEvent).toBeDefined();
      } finally {
        worker.shutdown();
        await run;
      }
    },
    continueAsNewTestTimeoutMs,
  );

  test(
    "a queueChanged signal buffered at the continueAsNew boundary is not stranded",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `session-${sessionId}`;
      // Exactly one turn is queued at start. The follow-up turn is enqueued
      // (durable Postgres queue) and a queueChanged signal sent only AFTER the
      // first turn has run — i.e. while the workflow is poised to continue-as-new.
      // The continueAsNew drops the in-memory wakeup counter, but the turn lives
      // in the queue, so the fresh run must still dispatch it.
      const queuedTurns = [queuedTurn("event-1")];
      const runs: string[] = [];
      const admission = createTurnAdmission(queuedTurns, async (_input, turn) => {
        runs.push(turn.triggerEventId);
        return { status: "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
        maybeContinueGoal: async () => ({ action: "none" }),
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [
            {
              ...scope,
              sessionId,
              initialEventId: "event-1",
              maxTurnsPerRun: 1,
            },
          ],
        });
        await waitFor(() => runs.length === 1);
        // Mirror the signaler contract: write the turn to the durable queue, THEN
        // signal. The signal lands while the first run is at (or racing toward)
        // its continueAsNew boundary.
        queuedTurns.push(queuedTurn("event-2"));
        if (backend === "temporal") {
          await client.workflow.getHandle(workflowId).signal("queueChanged");
        } else {
          // The Postgres wake is a signal-with-start (createOrchestratorSessionRouter):
          // it lands whether the loop is still finishing the first turn or
          // has just closed.
          await client.workflow.signalWithStart("sessionWorkflow", {
            taskQueue,
            workflowId,
            args: [{ ...scope, sessionId }],
            signal: "queueChanged",
            signalArgs: [],
          });
        }
        await handle.result();
        // The follow-up turn was claimed by the continued run, not lost.
        expect(runs).toEqual(["event-1", "event-2"]);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    continueAsNewTestTimeoutMs,
  );

  test(
    "a stale approval signal does not wedge the durable continueAsNew boundary",
    async () => {
      const taskQueue = `workflow-test-${crypto.randomUUID()}`;
      const scope = workflowScope();
      const sessionId = crypto.randomUUID();
      const workflowId = `session-${sessionId}`;
      // Approval truth lives in Postgres. Temporal signals are wakeups only, so a
      // duplicate/stale signal cannot manufacture another approval dispatch or
      // prevent continue-as-new. The durable pending approval is accepted once;
      // the surplus signal is ignored when the next peek observes normal work.
      const queuedTurns = [queuedTurn("event-1"), queuedTurn("event-2")];
      const runs: string[] = [];
      const admission = createTurnAdmission(queuedTurns, async (input, turn) => {
        const eventId =
          input.trigger.kind === "approval" ? input.trigger.triggerEventId : turn.triggerEventId;
        runs.push(eventId);
        return { status: eventId === "event-1" ? "requires_action" : "idle" };
      });
      const worker = await testWorker(nativeConnection, taskQueue, {
        ...admission.activities,
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({
          action: "continue" as const,
        }),
        maybeContinueGoal: async () => ({ action: "none" }),
      });
      const run = worker.run();
      try {
        const client = sessionClient(connection);
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [
            {
              ...scope,
              sessionId,
              initialEventId: "event-1",
              maxTurnsPerRun: 1,
            },
          ],
        });
        // Wait until the first turn is blocked on approval, then submit two
        // signals. Only approval-1 exists in durable admission state.
        await waitFor(() => runs.length === 1);
        admission.approve("approval-1");
        await client.workflow.getHandle(workflowId).signal("approvalDecision", "approval-1");
        await client.workflow.getHandle(workflowId).signal("approvalDecision", "approval-2");
        // The handle follows the continueAsNew chain: it resolves only if the
        // boundary was NOT wedged and the continued run drained event-2 to idle.
        await handle.result();
        // event-1 (requires_action), approval-1 (re-run to idle), event-2 (on the
        // continued run). The stale approval-2 never drives a dispatch.
        expect(runs).toEqual(["event-1", "approval-1", "event-2"]);

        // Temporal history from here on; the Postgres loop has no runs to split.
        if (backend !== "temporal") return;
        // The first run ended by continuing-as-new despite the stale approval, and
        // event-2 was claimed by the fresh continued run — not stranded.
        const firstRun = client.workflow.getHandle(workflowId, handle.firstExecutionRunId);
        const history = await firstRun.fetchHistory();
        const continuedEvent = (history.events ?? []).find(
          (event) => event.workflowExecutionContinuedAsNewEventAttributes != null,
        );
        expect(continuedEvent).toBeDefined();
        const continuedInput = decodeContinuedInput(continuedEvent);
        expect(continuedInput).toEqual({
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          sessionId,
          maxTurnsPerRun: 1,
        });
        expect(continuedInput.initialEventId).toBeUndefined();
      } finally {
        worker.shutdown();
        await run;
      }
    },
    continueAsNewTestTimeoutMs,
  );
});

/** Patch ids recorded in a fetched or JSON-exported workflow history. */
function patchIds(history: {
  events?: Array<{ markerRecordedEventAttributes?: unknown }> | null;
}): string[] {
  const ids: string[] = [];
  for (const event of history.events ?? []) {
    const marker = event.markerRecordedEventAttributes as
      | {
          details?: Record<
            string,
            { payloads?: Array<{ data?: Uint8Array | string | null }> | null } | null
          > | null;
        }
      | null
      | undefined;
    const data = marker?.details?.["patch-data"]?.payloads?.[0]?.data;
    if (data == null) continue;
    const text =
      typeof data === "string"
        ? Buffer.from(data, "base64").toString("utf8")
        : Buffer.from(data).toString("utf8");
    const id = (JSON.parse(text) as { id?: unknown }).id;
    if (typeof id === "string") ids.push(id);
  }
  return ids;
}

/**
 * A capacity waiter's wake as production commits it: the waiter's wake
 * revision moves in PostgreSQL first, then the typed signal is sent. A peek
 * of a waiter with an unobserved revision returns an immediate check, so a
 * signal that races a continue-as-new boundary is never needed.
 */
function durableCapacityWake(waiter: { nextCheckAt: string; wakeRevision: number }) {
  let committed = waiter.wakeRevision;
  let observed = waiter.wakeRevision;
  return {
    async signal(
      handle: { signal: (name: string, revision: number) => Promise<void> },
      revision: number,
    ) {
      committed = Math.max(committed, revision);
      await handle.signal("codexCapacityChanged", revision);
    },
    observe() {
      observed = committed;
    },
    peek(peekSessionWork: () => Promise<{ kind: string; ref?: unknown }>) {
      return async () => {
        const peek = await peekSessionWork();
        if (peek.kind !== "capacity-wait") return peek;
        return {
          kind: "capacity-wait",
          ref: {
            ...(peek.ref as object),
            wakeRevision: committed,
            nextCheckAt: committed > observed ? new Date(0).toISOString() : waiter.nextCheckAt,
          },
        } as const;
      };
    },
  };
}

/** Every run of one workflow id, oldest first. */
async function allRunHistories(client: Client, workflowId: string) {
  const runs: Array<{ runId: string; startTime: Date }> = [];
  for await (const execution of client.workflow.list({ query: `WorkflowId = "${workflowId}"` })) {
    runs.push({ runId: execution.runId, startTime: execution.startTime });
  }
  runs.sort((a, b) => a.startTime.getTime() - b.startTime.getTime());
  return await Promise.all(
    runs.map(({ runId }) => client.workflow.getHandle(workflowId, runId).fetchHistory()),
  );
}

/**
 * Every run of one workflow id, oldest first, followed through each run's
 * continue-as-new event rather than visibility, which may lag the newest run.
 */
async function continuedRunHistories(client: Client, workflowId: string, firstRunId: string) {
  const histories = [];
  let runId: string | null | undefined = firstRunId;
  while (runId) {
    const history = await client.workflow.getHandle(workflowId, runId).fetchHistory();
    histories.push(history);
    const last = history.events?.at(-1);
    runId = last?.workflowExecutionContinuedAsNewEventAttributes?.newExecutionRunId;
  }
  return histories;
}

function decodeContinuedInput(
  event:
    | {
        workflowExecutionContinuedAsNewEventAttributes?: {
          input?: { payloads?: unknown[] | null } | null;
        } | null;
      }
    | undefined,
): Record<string, unknown> {
  const payload = event?.workflowExecutionContinuedAsNewEventAttributes?.input?.payloads?.[0] as
    | { data?: Uint8Array }
    | undefined;
  if (!payload?.data) {
    throw new Error("continueAsNew event carried no input payload");
  }
  return JSON.parse(Buffer.from(payload.data).toString("utf8")) as Record<string, unknown>;
}

type WorkflowTestTurn = { id: string; triggerEventId: string };

function createTurnAdmission(
  queuedTurns: WorkflowTestTurn[],
  run: (
    input: {
      attemptId: string;
      trigger: { kind: "next" } | { kind: "approval"; triggerEventId: string };
      [key: string]: unknown;
    },
    turn: WorkflowTestTurn,
  ) => Promise<Record<string, unknown>>,
) {
  let current: WorkflowTestTurn | null = null;
  let currentAttemptId: string | null = null;
  let currentState: "running" | "approval" | "recovering" | "capacity" | null = null;
  let interruptionPending = false;
  let controlActive = true;
  let approvalEventId: string | null = null;
  let capacityRef: {
    waiterId: string;
    generation: number;
    nextCheckAt: string;
    wakeRevision: number;
  } | null = null;
  return {
    approve(eventId: string) {
      approvalEventId = eventId;
    },
    recover() {
      if (!current) throw new Error("cannot recover without a current turn");
      currentState = "recovering";
    },
    requestInterruption() {
      if (!currentAttemptId) throw new Error("cannot interrupt without a current attempt");
      interruptionPending = true;
    },
    commitCapacityWait(ref: NonNullable<typeof capacityRef>) {
      if (!current || currentState !== "running") {
        throw new Error("cannot commit capacity wait without a running turn");
      }
      currentAttemptId = null;
      currentState = "capacity";
      capacityRef = ref;
    },
    resumeCapacity() {
      if (currentState !== "capacity") {
        throw new Error("cannot resume without a durable capacity wait");
      }
      if (!current) throw new Error("capacity wait lost its same logical turn");
      currentState = "recovering";
      capacityRef = null;
    },
    pauseControl() {
      controlActive = false;
    },
    resumeControl() {
      controlActive = true;
    },
    supersede() {
      current = null;
      currentAttemptId = null;
      currentState = null;
      interruptionPending = false;
      approvalEventId = null;
      capacityRef = null;
    },
    activities: {
      peekSessionWork: async () => {
        if (interruptionPending) {
          if (!currentAttemptId) throw new Error("interruption lost its current attempt");
          return {
            kind: "interruption-pending",
            attemptId: currentAttemptId,
          } as const;
        }
        if (!controlActive) return { kind: "idle" } as const;
        if (currentState === "approval") {
          return approvalEventId
            ? ({
                kind: "approval-pending",
                triggerEventId: approvalEventId,
              } as const)
            : ({ kind: "approval-wait" } as const);
        }
        if (currentState === "capacity") {
          if (!capacityRef) throw new Error("capacity admission lost its durable waiter");
          return { kind: "capacity-wait", ref: capacityRef } as const;
        }
        if (currentState === "recovering" || queuedTurns.length > 0) {
          return { kind: "runnable" } as const;
        }
        return { kind: "idle" } as const;
      },
      runAgentTurn: async (input: {
        attemptId: string;
        trigger: { kind: "next" } | { kind: "approval"; triggerEventId: string };
        [key: string]: unknown;
      }) => {
        if (input.trigger.kind === "approval") {
          if (!current || currentState !== "approval") {
            return { status: "unclaimed", reason: "stale-approval" } as const;
          }
          if (approvalEventId !== input.trigger.triggerEventId) {
            return { status: "unclaimed", reason: "stale-approval" } as const;
          }
          approvalEventId = null;
        } else if (currentState === "recovering") {
          if (!current) throw new Error("recovering admission lost its current turn");
        } else {
          current = queuedTurns.shift() ?? null;
          if (!current) return { status: "unclaimed", reason: "no-work" } as const;
        }
        currentState = "running";
        currentAttemptId = input.attemptId;
        const turn = current;
        const result = await run(input, turn!);
        if (result.status === "requires_action") {
          currentState = "approval";
        } else if (result.status === "recovering") {
          currentState = "recovering";
        } else if (result.status === "cancelled") {
          // Returned without settling: the turn stays this attempt's until recovery closes it.
        } else if (result.capacityWait) {
          currentAttemptId = null;
          currentState = "capacity";
          capacityRef = result.capacityWait as typeof capacityRef;
        } else {
          current = null;
          currentAttemptId = null;
          currentState = null;
        }
        return {
          ...result,
          turnId: turn!.id,
          attemptId: input.attemptId,
        };
      },
    },
  };
}

function queuedTurn(triggerEventId: string): WorkflowTestTurn {
  return {
    id: crypto.randomUUID(),
    triggerEventId,
  };
}

/** A durable session whose only turn is running: the turn whose end captures. */
async function captureYieldSession(db: Database, options: { goal?: string } = {}) {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(db, {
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
  const session = await createSession(db, {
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
  await initializeSessionStartAtomically(db, {
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
    ...(options.goal ? { goal: { text: options.goal, mutationPolicy: "preserve_intent" } } : {}),
  });
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(db, workspaceId, {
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
    sessionId: session.id,
    turnId: claim.turn.id,
    triggerEventId: claim.turn.triggerEventId,
    attemptId,
  };
}

/** The durable turn completes, as it has by the time its turn-end capture runs. */
async function completeCaptureYieldTurn(
  db: Database,
  session: Awaited<ReturnType<typeof captureYieldSession>>,
): Promise<void> {
  const settled = await applySessionTurnSettlement(db, session.workspaceId, {
    sessionId: session.sessionId,
    turnId: session.turnId,
    triggerEventId: session.triggerEventId,
    attemptId: session.attemptId,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [{ type: "turn.completed", payload: { reason: "test" } }],
  });
  if (settled.action !== "settled") throw new Error(`turn did not settle: ${settled.action}`);
}

async function addCaptureYieldChildResult(
  db: Database,
  session: Awaited<ReturnType<typeof captureYieldSession>>,
): Promise<void> {
  const childSessionId = crypto.randomUUID();
  const result = await addSessionSystemUpdate(db, {
    accountId: session.accountId,
    workspaceId: session.workspaceId,
    sessionId: session.sessionId,
    kind: "child_terminal_result",
    classification: "success",
    sourceId: childSessionId,
    dedupeKey: `child_terminal_result:${childSessionId}`,
    summary: "Child completed",
    payload: { type: "child_terminal_result", childSessionId, status: "idle" },
  });
  if (!result.added) throw new Error(`child result was not added: ${result.reason}`);
}

function workflowScope(): { accountId: string; workspaceId: string } {
  return {
    accountId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
  };
}

async function testWorker(
  nativeConnection: NativeConnection,
  taskQueue: string,
  activities: Record<string, (...args: any[]) => Promise<unknown>>,
  postgresOptions: PostgresTestWorkerOptions = {},
): Promise<{ run: () => Promise<void>; shutdown: () => void }> {
  if (backend === "postgres") {
    if (!orchestratorDatabase) throw new Error("the orchestrator test database is not ready");
    return postgresTestWorker(orchestratorDatabase, taskQueue, activities, postgresOptions);
  }
  const defaults = {
    enqueueGoalRetryWake: async () => undefined,
    maybeContinueGoal: async () => ({ action: "none" }),
    getCodexCapacityWait: async () => null,
    reconcileCodexCapacityWait: async () => ({ action: "stale" }),
    reconcileSessionAttemptQuiescence: async () => ({ action: "stale" }),
    reserveScheduledTaskStartSlot: async () => ({ delayMs: 0 }),
    ...activities,
  };
  const { runAgentTurn, ...controlActivities } = defaults;
  if (!runAgentTurn) throw new Error("turn activity is missing from workflow test");
  const [control, turns] = await Promise.all([
    Worker.create({
      connection: nativeConnection,
      namespace: "default",
      taskQueue,
      workflowsPath: workflowDefinitionsPath,
      activities: controlActivities,
      maxConcurrentActivityTaskExecutions: CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES,
    }),
    Worker.create({
      connection: nativeConnection,
      namespace: "default",
      taskQueue: turnTaskQueue(taskQueue),
      activities: { runAgentTurn },
      tuner: integrationTurnTuner(),
    }),
  ]);
  return {
    run: async () => {
      await Promise.all([control.run(), turns.run()]);
    },
    shutdown: () => {
      control.shutdown();
      turns.shutdown();
    },
  };
}

/**
 * A worker for the non-session workflows: the Temporal test worker, or the
 * Postgres job engine's lanes (one set of queues per database, not per task
 * queue) with the same defaults.
 */
async function jobWorker(
  nativeConnection: NativeConnection,
  taskQueue: string,
  activities: Record<string, (...args: any[]) => Promise<unknown>>,
): Promise<{ run: () => Promise<void>; shutdown: () => void }> {
  if (backend === "postgres") {
    if (!orchestratorDatabase) throw new Error("the orchestrator test database is not ready");
    return await postgresJobWorker(orchestratorDatabase, {
      reserveScheduledTaskStartSlot: async () => ({ delayMs: 0 }),
      ...activities,
    });
  }
  return await testWorker(nativeConnection, taskQueue, activities);
}

function integrationTurnTuner() {
  return createTurnWorkerTuner({
    memorySnapshot: () => ({
      currentBytes: 256 * 1024 * 1024,
      limitBytes: 4 * 1024 * 1024 * 1024,
      source: "cgroup-v2",
    }),
  }).tuner;
}
