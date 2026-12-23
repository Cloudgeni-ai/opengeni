import { afterAll, beforeAll, describe, expect, test as bunTest } from "bun:test";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import postgres from "postgres";
import type { AccessGrant, SessionEvent } from "@opengeni/contracts";
import {
  controlHumanSessionWorkstream,
  createSessionForRequest,
  postUserMessageTurn,
  steerHumanQueuePrompt,
  type ApiRouteDeps,
} from "@opengeni/core";
import {
  addSessionSystemUpdate,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSessionGoal,
  createSession,
  getSessionHistoryItems,
  getSession,
  getSessionTurn,
  getSessionQueueSnapshot,
  listOutstandingSessionSystemUpdates,
  listSessionEvents,
  listSessionSystemUpdatesForTurn,
  listSessionTurns,
  markSessionWorkflowWakeDelivered,
  steerAgentSessionInTransaction,
  withWorkspaceSessionActivityRls,
} from "@opengeni/db";
import { migrate } from "@opengeni/db/migrate";
import { createNatsEventBus, type EventBus } from "@opengeni/events";
import { createProductionAgentRuntime } from "@opengeni/runtime";
import { ScriptedModel } from "@opengeni/testing/scripted-model";
import { startTestServices, type TestServices } from "@opengeni/testing/compose";
import { testSettings } from "@opengeni/testing/settings";
import { waitFor } from "@opengeni/testing/process";
import { quarantineTest } from "@opengeni/testing/quarantine";
import { createActivityTestHarness } from "../../apps/worker/src/activities";
import { goalContinuationPrompt } from "../../apps/worker/src/activities/goals";
import {
  CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES,
  createTurnWorkerTuner,
} from "../../apps/worker/src/concurrency";
import { turnTaskQueue } from "../../apps/worker/src/workflows/activities";
import { submitTestHumanPrompt } from "./helpers/session-control";
import { errorMessage } from "@opengeni/contracts/values";
import { currentActivityContext } from "../../apps/worker/src/activities/activity-context";

// Tests listed in packages/testing/quarantine.json still run but do not fail the lane.
const test = quarantineTest(bunTest, import.meta.path);

type RequiredServices = Pick<
  TestServices,
  "databaseUrl" | "natsUrl" | "temporalHost" | "migrate" | "down"
> & { databaseAdminUrl: string };

const integrationTimeoutMs = 180_000;
const workerDeathTimeoutMs = 300_000;

describe("durable queue control integration (real Postgres/NATS/Temporal)", () => {
  let services: RequiredServices;
  let admin: postgres.Sql;
  let dbClient: ReturnType<typeof createDb>;
  let bus: EventBus;
  let connection: Connection;
  let nativeConnection: NativeConnection;

  beforeAll(async () => {
    services = await requiredServices();
    await services.migrate();
    admin = postgres(services.databaseAdminUrl, { max: 2 });
    dbClient = createDb(services.databaseUrl);
    bus = await createNatsEventBus(services.natsUrl);
    connection = await Connection.connect({ address: services.temporalHost });
    nativeConnection = await NativeConnection.connect({ address: services.temporalHost });
  }, 300_000);

  afterAll(async () => {
    await connection?.close();
    await nativeConnection?.close();
    await bus?.close();
    await dbClient?.close();
    await admin?.end().catch(() => undefined);
    await services?.down();
  }, 60_000);

  test(
    "100 concurrent internal updates coalesce into the urgent Steer inference without entering the prompt queue",
    async () => {
      const grant = await testGrant(dbClient.db, "fan-in-steer");
      const session = await createDurableSession(dbClient.db, grant, "fan-in then urgent steer");
      const initial = await submitTestHumanPrompt(dbClient.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: session.id,
        subjectId: grant.subjectId,
        text: "long-running initial work",
        resources: [],
        tools: [],
        operationKey: `integration-initial-${crypto.randomUUID()}`,
        delivery: "send",
        reasoningEffortFallback: "low",
      });
      const taskQueue = `durable-fan-in-${crypto.randomUUID()}`;
      const model = new ScriptedModel([
        {
          id: "fan-in-initial",
          chunks: Array.from({ length: 10_000 }, () => "working "),
          delayMs: 10,
        },
        { id: "fan-in-urgent", outputText: "urgent correction and internal updates handled" },
      ]);
      const settings = testSettings({
        databaseUrl: services.databaseUrl,
        natsUrl: services.natsUrl,
        temporalHost: services.temporalHost,
        temporalTaskQueue: taskQueue,
      });
      const workflowClient = sessionWorkflowClient(
        new Client({ connection }),
        taskQueue,
        dbClient.db,
      );
      const activities = createActivityTestHarness({
        settings,
        db: dbClient.db,
        bus,
        runtime: createProductionAgentRuntime({ model }),
        wakeSessionWorkflow: workflowClient.wakeSessionWorkflow,
      });
      const worker = await integrationWorker(nativeConnection, taskQueue, activities);
      const workerRun = worker.run();
      const live: SessionEvent[] = [];
      const unsubscribe = await bus.subscribe(grant.workspaceId, session.id, (events) => {
        live.push(...events);
      });
      const temporal = new Client({ connection });
      const handle = await temporal.workflow.signalWithStart("sessionWorkflow", {
        taskQueue,
        workflowId: initial.turn.temporalWorkflowId,
        workflowIdReusePolicy: "ALLOW_DUPLICATE",
        args: [
          {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            sessionId: session.id,
          },
        ],
        signal: "queueChanged",
      });

      try {
        await waitFor(() => model.calls === 1);
        const caller = await getSessionTurn(dbClient.db, grant.workspaceId, initial.turn.id);
        if (!caller?.activeAttemptId) throw new Error("missing live sender attempt");
        const updates = await Promise.all(
          Array.from({ length: 100 }, (_, index) =>
            addSessionSystemUpdate(dbClient.db, {
              ...neutralSystemUpdateInput(grant, session.id, "notices:integration", index),
              lineage: {
                callerSessionId: session.id,
                callerTurnId: caller.id,
                callerAttemptId: caller.activeAttemptId,
                callerExecutionGeneration: caller.executionGeneration,
              },
            }),
          ),
        );
        const acceptedUpdates = updates.filter(
          (result): result is Exclude<typeof result, { reason: "session_cancelled" }> =>
            result.reason !== "session_cancelled",
        );
        expect(acceptedUpdates).toHaveLength(100);
        for (const result of acceptedUpdates) {
          if (result.added && result.events.length > 0) {
            await bus.publish(grant.workspaceId, session.id, result.events);
          }
        }

        const beforeSteer = await getSessionQueueSnapshot(
          dbClient.db,
          grant.workspaceId,
          session.id,
        );
        // The current inference is deliberately outside the visible prompt queue.
        expect(beforeSteer?.items).toHaveLength(0);
        expect(beforeSteer?.items.every((turn) => ["user", "api"].includes(turn.source))).toBe(
          true,
        );
        expect(
          await listOutstandingSessionSystemUpdates(dbClient.db, grant.workspaceId, session.id),
        ).toHaveLength(100);
        const steerRequestedAt = performance.now();
        const urgent = await postUserMessageTurn({
          db: dbClient.db,
          bus,
          workflowClient,
          settings,
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId: session.id,
          // The same human who started the work steers it, as the HTTP route
          // does; their agent messages join that request's context.
          actor: grant.subjectId,
          text: "urgent correction",
          resources: [],
          tools: [],
          clientEventId: `integration-urgent-${crypto.randomUUID()}`,
          delivery: "steer",
          controlEtag: beforeSteer!.effectiveControl.controlEtag,
        });
        try {
          await waitFor(() => model.calls === 2, {
            timeoutMs: 2_000,
            intervalMs: 10,
            describe: () =>
              `replacement model call did not start within the 2s Steer budget; calls=${model.calls}`,
          });
        } catch (error) {
          const diagnosticEvents = await listSessionEvents(
            dbClient.db,
            grant.workspaceId,
            session.id,
            0,
            2_000,
          );
          const diagnosticQueue = await getSessionQueueSnapshot(
            dbClient.db,
            grant.workspaceId,
            session.id,
          );
          throw new Error(
            `${errorMessage(error)}; ` +
              `queue=${JSON.stringify({
                version: diagnosticQueue?.version,
                stopping: diagnosticQueue?.stoppingPreviousAttempt,
                items: diagnosticQueue?.items.map((turn) => turn.id),
              })}; tail=${JSON.stringify(
                diagnosticEvents.slice(-8).map((event) => ({
                  sequence: event.sequence,
                  type: event.type,
                  turnId: event.turnId,
                  payload: event.payload,
                })),
              )}`,
            { cause: error },
          );
        }
        expect(performance.now() - steerRequestedAt).toBeLessThan(2_000);

        await handle.result();
        const turns = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
        expect(turns).toHaveLength(2);
        expect(turns.find((turn) => turn.id === initial.turn.id)?.status).toBe("superseded");
        expect(turns.find((turn) => turn.id === urgent.turn.id)?.status).toBe("completed");

        const events = await listSessionEvents(
          dbClient.db,
          grant.workspaceId,
          session.id,
          0,
          2_000,
        );
        const startedTurnIds = events
          .filter((event) => event.type === "turn.started")
          .map((event) => event.turnId);
        expect(startedTurnIds).toEqual([initial.turn.id, urgent.turn.id]);
        expect(
          events.filter(
            (event) => event.type === "turn.superseded" && event.turnId === initial.turn.id,
          ),
        ).toHaveLength(1);
        const steerRequested = events.find(
          (event) =>
            event.type === "session.control.steer_requested" &&
            event.payload.targetTurnId === urgent.turn.id,
        );
        // The Steer cuts the streaming answer and the initial attempt hands over
        // itself at that boundary: nothing is interrupted or left to quiesce.
        const handedOver = events.find(
          (event) => event.type === "turn.superseded" && event.turnId === initial.turn.id,
        );
        const replacementStarted = events.find(
          (event) => event.type === "turn.started" && event.turnId === urgent.turn.id,
        );
        expect(steerRequested).toBeDefined();
        expect(handedOver).toBeDefined();
        expect(replacementStarted).toBeDefined();
        expect(handedOver!.sequence).toBeGreaterThan(steerRequested!.sequence);
        expect(replacementStarted!.sequence).toBeGreaterThan(handedOver!.sequence);
        expect(
          Date.parse(handedOver!.occurredAt) - Date.parse(urgent.accepted.occurredAt),
        ).toBeLessThan(2_000);
        expect(urgent.turn.metadata).toMatchObject({ interruptionCount: 0 });
        expect(model.calls).toBe(2);
        const deliveredUpdates = await listSessionSystemUpdatesForTurn(
          dbClient.db,
          grant.workspaceId,
          session.id,
          urgent.turn.id,
        );
        expect(deliveredUpdates).toHaveLength(100);
        expect(new Set(deliveredUpdates.map((update) => update.id)).size).toBe(100);
        expect(
          events.filter(
            (event) => event.type === "system.update.delivered" && event.turnId === urgent.turn.id,
          ),
        ).toHaveLength(1);
        expect(live.some((event) => event.id === urgent.accepted.id)).toBe(true);
        expect(await getSession(dbClient.db, grant.workspaceId, session.id)).toMatchObject({
          status: "idle",
          activeTurnId: null,
        });
      } finally {
        unsubscribe();
        worker.shutdown();
        await workerRun;
      }
    },
    integrationTimeoutMs,
  );

  test(
    "an exhausted activity receipt recovers through one exact Temporal proof without replay",
    async () => {
      const grant = await testGrant(dbClient.db, "quiescence-receipt-exhaustion");
      const session = await createDurableSession(
        dbClient.db,
        grant,
        "quiescence receipt recovery session",
      );
      const initialText = `receipt exhaustion initial ${crypto.randomUUID()}`;
      const steerText = `receipt exhaustion replacement ${crypto.randomUUID()}`;
      const initial = await submitTestHumanPrompt(dbClient.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: session.id,
        subjectId: grant.subjectId,
        text: initialText,
        resources: [],
        tools: [],
        operationKey: `receipt-exhaustion-initial-${crypto.randomUUID()}`,
        delivery: "send",
        reasoningEffortFallback: "low",
      });
      const taskQueue = `durable-quiescence-recovery-${crypto.randomUUID()}`;
      const model = new ScriptedModel([
        {
          id: "receipt-exhaustion-original",
          chunks: Array.from({ length: 10_000 }, () => "old-output "),
          delayMs: 10,
        },
        {
          id: "receipt-exhaustion-replacement",
          outputText: "replacement completed after durable receipt recovery",
        },
      ]);
      const settings = testSettings({
        databaseUrl: services.databaseUrl,
        natsUrl: services.natsUrl,
        temporalHost: services.temporalHost,
        temporalTaskQueue: taskQueue,
      });
      const temporal = new Client({ connection });
      const workflowClient = sessionWorkflowClient(temporal, taskQueue, dbClient.db);
      const realActivities = createActivityTestHarness({
        settings,
        db: dbClient.db,
        bus,
        runtime: createProductionAgentRuntime({ model }),
        wakeSessionWorkflow: workflowClient.wakeSessionWorkflow,
        signalSessionAttemptQuiesced: workflowClient.signalSessionAttemptQuiesced,
      });
      let recoveryActivityExecutions = 0;
      const activities = {
        ...realActivities,
        persistSessionAttemptQuiescence: async (
          input: Parameters<typeof realActivities.persistSessionAttemptQuiescence>[0],
        ) => {
          recoveryActivityExecutions += 1;
          return await realActivities.persistSessionAttemptQuiescence(input);
        },
      };
      // Three failures exhaust the dying runAgentTurn helper. Three more
      // exhaust the first DB-only control-activity execution. Temporal then
      // retries that exact idempotent activity, whose seventh UPDATE commits.
      const fault = await installQuiescenceReceiptFault(admin, session.id, 6);
      let worker: Awaited<ReturnType<typeof integrationWorker>> | undefined;
      let workerRun: Promise<void> | undefined;

      try {
        worker = await integrationWorker(nativeConnection, taskQueue, activities);
        workerRun = worker.run();
        const handle = await temporal.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: initial.turn.temporalWorkflowId,
          args: [
            {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              sessionId: session.id,
            },
          ],
        });

        await waitFor(() => model.calls === 1);
        const beforeSteer = await getSessionQueueSnapshot(
          dbClient.db,
          grant.workspaceId,
          session.id,
        );
        const urgent = await postUserMessageTurn({
          db: dbClient.db,
          bus,
          workflowClient,
          settings,
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId: session.id,
          text: steerText,
          resources: [],
          tools: [],
          clientEventId: `receipt-exhaustion-steer-${crypto.randomUUID()}`,
          delivery: "send",
          controlEtag: beforeSteer!.effectiveControl.controlEtag,
        });
        expect(urgent.turn.status).toBe("queued");
        // A plain Steer hands over cooperatively at the next model step, with
        // no quiescence. "Send now" on the queued message is the interrupting
        // Steer that physically quiesces the running attempt.
        await steerHumanQueuePrompt(
          { db: dbClient.db, bus, workflowClient },
          {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            sessionId: session.id,
            subjectId: grant.subjectId,
          },
          urgent.turn.id,
          {
            clientEventId: `receipt-exhaustion-send-now-${crypto.randomUUID()}`,
            expectedTurnVersion: urgent.turn.version,
            interrupt: true,
          },
        );

        await handle.result();

        expect(recoveryActivityExecutions).toBe(2);
        expect(await fault.attempts()).toBe(7);
        expect(model.calls).toBe(2);
        const turns = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
        expect(turns).toHaveLength(2);
        expect(turns.find((turn) => turn.id === initial.turn.id)?.status).toBe("superseded");
        expect(turns.find((turn) => turn.id === urgent.turn.id)?.status).toBe("completed");

        const events = await listSessionEvents(
          dbClient.db,
          grant.workspaceId,
          session.id,
          0,
          2_000,
        );
        const quiesced = events.filter(
          (event) =>
            event.type === "session.queue.changed" &&
            event.turnId === initial.turn.id &&
            event.payload.operation === "attempt_quiesced",
        );
        const started = events.filter((event) => event.type === "turn.started");
        expect(quiesced).toHaveLength(1);
        expect(started.map((event) => event.turnId)).toEqual([initial.turn.id, urgent.turn.id]);
        expect(started[1]!.sequence).toBeGreaterThan(quiesced[0]!.sequence);
        expect(
          events.filter(
            (event) =>
              event.type === "agent.message.delta" &&
              event.turnId === initial.turn.id &&
              event.sequence > quiesced[0]!.sequence,
          ),
        ).toHaveLength(0);
        expect(events.filter((event) => event.type.startsWith("tool."))).toHaveLength(0);

        const history = JSON.stringify(
          await getSessionHistoryItems(dbClient.db, grant.workspaceId, session.id),
        );
        const replacementRequest = JSON.stringify(model.requests[1]?.input ?? null);
        expect(countOccurrences(history, initialText)).toBe(1);
        expect(countOccurrences(history, steerText)).toBe(1);
        expect(countOccurrences(replacementRequest, initialText)).toBe(1);
        expect(countOccurrences(replacementRequest, steerText)).toBe(1);
        expect(
          await getSessionQueueSnapshot(dbClient.db, grant.workspaceId, session.id),
        ).toMatchObject({
          stoppingPreviousAttempt: false,
          items: [],
        });
        expect(await getSession(dbClient.db, grant.workspaceId, session.id)).toMatchObject({
          status: "idle",
          activeTurnId: null,
        });
      } finally {
        try {
          worker?.shutdown();
          await workerRun;
        } finally {
          await fault.drop();
        }
      }
    },
    integrationTimeoutMs,
  );

  test(
    "session create returns while Temporal stalls and the durable wake dispatcher starts its run",
    async () => {
      const grant = await testGrant(dbClient.db, "stalled-create-wake");
      const taskQueue = `durable-stalled-create-${crypto.randomUUID()}`;
      const model = new ScriptedModel("started after a stalled create wake");
      const settings = testSettings({
        databaseUrl: services.databaseUrl,
        natsUrl: services.natsUrl,
        temporalHost: services.temporalHost,
        temporalTaskQueue: taskQueue,
        sandboxBackend: "none",
        openaiAllowedModels: "scripted-model",
      });
      const temporal = new Client({ connection });
      const workflowClient = sessionWorkflowClient(temporal, taskQueue, dbClient.db);
      // The API's Temporal frontend accepts the immediate signal and never answers.
      const stalledSignals: Array<{ sessionId: string; wakeRevision: number }> = [];
      const noop = async () => undefined;
      const apiDeps = {
        db: dbClient.db,
        settings,
        bus,
        workflowClient: {
          wakeSessionWorkflow: (wake: { sessionId: string; wakeRevision: number }) => {
            stalledSignals.push(wake);
            return new Promise<never>(() => undefined);
          },
          requestSessionWorkflowWakeDispatch: noop,
          signalUserMessage: noop,
        },
        objectStorage: null,
        githubStateSecret: "test",
        documentIndexer: { indexDocument: noop },
        getDocumentServices: () => ({}),
      } as unknown as ApiRouteDeps;

      const requestedAt = performance.now();
      const created = await Promise.race([
        createSessionForRequest(apiDeps, grant, grant.workspaceId, {
          initialMessage: "start once Temporal answers",
          model: "scripted-model",
          sandboxBackend: "none",
        }),
        Bun.sleep(30_000).then(() => null),
      ]);
      if (!created) throw new Error("session create waited on the stalled Temporal wake");
      const createMs = performance.now() - requestedAt;
      expect(created.status).toBe("queued");
      expect(stalledSignals.map((wake) => wake.sessionId)).toEqual([created.id]);
      const pending = await workflowWakeRow(admin, grant.workspaceId, created.id);
      expect(pending?.wakeRevision).toBe(stalledSignals[0]!.wakeRevision);
      expect(pending?.deliveredRevision).toBeLessThan(stalledSignals[0]!.wakeRevision);

      const activities = createActivityTestHarness({
        settings,
        db: dbClient.db,
        bus,
        runtime: createProductionAgentRuntime({ model }),
        wakeSessionWorkflow: workflowClient.wakeSessionWorkflow,
      });
      const worker = await integrationWorker(nativeConnection, taskQueue, activities);
      const workerRun = worker.run();
      try {
        // The control worker's repair cadence runs this dispatcher; Temporal
        // now answers, so the owed revision starts the session workflow.
        const repair = await activities.dispatchSessionWorkflowWakes();
        expect(repair.failed).toBe(0);
        expect(repair.claimed).toBeGreaterThanOrEqual(1);
        let turns: Awaited<ReturnType<typeof listSessionTurns>> = [];
        await waitFor(
          async () => {
            turns = await listSessionTurns(dbClient.db, grant.workspaceId, created.id);
            return turns.length === 1 && turns[0]!.status === "completed";
          },
          {
            describe: () =>
              JSON.stringify({
                createMs,
                turns: turns.map((turn) => ({ status: turn.status, source: turn.source })),
              }),
          },
        );
        expect(turns[0]!.id).toBe(created.initialTurnId!);
        expect(
          model.requests.filter((request) => JSON.stringify(request).includes(created.id)),
        ).toHaveLength(1);
        // Claiming the turn lets a later delivery acknowledge the revision.
        // Each claim backs the outbox row off, so a pass can find nothing due;
        // keep dispatching as the control worker's repair cadence does.
        await waitFor(async () => {
          await activities.dispatchSessionWorkflowWakes();
          const row = await workflowWakeRow(admin, grant.workspaceId, created.id);
          return (row?.deliveredRevision ?? 0) >= stalledSignals[0]!.wakeRevision;
        });
      } finally {
        worker.shutdown();
        await workerRun;
      }
    },
    integrationTimeoutMs,
  );

  test(
    "a DB-committed lost internal-update wake is repaired without duplicating its inference",
    async () => {
      const grant = await testGrant(dbClient.db, "lost-wake");
      const session = await createDurableSession(dbClient.db, grant, "repair a lost Temporal wake");
      const goal = await createSessionGoal(dbClient.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: session.id,
        text: "consume every child result before completing",
        createdBy: "api",
      });
      const taskQueue = `durable-lost-wake-${crypto.randomUUID()}`;
      const model = new ScriptedModel("repaired wake consumed once");
      const settings = testSettings({
        databaseUrl: services.databaseUrl,
        natsUrl: services.natsUrl,
        temporalHost: services.temporalHost,
        temporalTaskQueue: taskQueue,
      });
      const temporal = new Client({ connection });
      const workflowClient = sessionWorkflowClient(temporal, taskQueue, dbClient.db);
      const activities = createActivityTestHarness({
        settings,
        db: dbClient.db,
        bus,
        runtime: createProductionAgentRuntime({ model }),
        wakeSessionWorkflow: workflowClient.wakeSessionWorkflow,
      });
      const live: SessionEvent[] = [];
      const unsubscribe = await bus.subscribe(grant.workspaceId, session.id, (events) => {
        live.push(...events);
      });

      const input = systemUpdateInput(grant, session.id, "lost-wake:integration", 0);
      const committed = await addSessionSystemUpdate(dbClient.db, input);
      if (committed.reason === "session_cancelled") throw new Error("unexpected cancelled session");
      expect(committed).toMatchObject({ added: true, reason: "added", shouldWake: true });
      const committedEventIds = committed.events.map((event) => event.id);

      // Simulate the process dying after the Postgres commit but before NATS
      // publish / Temporal signal. The replacement worker's bounded durable
      // repair scan must start the claimable session from Postgres truth.
      const firstWorker = await integrationWorker(nativeConnection, taskQueue, activities);
      const firstRun = firstWorker.run();
      firstWorker.shutdown();
      await firstRun;
      const secondWorker = await integrationWorker(nativeConnection, taskQueue, activities);
      const secondRun = secondWorker.run();
      try {
        const duplicate = await addSessionSystemUpdate(dbClient.db, input);
        if (duplicate.reason === "session_cancelled") {
          throw new Error("unexpected cancelled session on duplicate");
        }
        expect(duplicate).toMatchObject({
          added: false,
          reason: "duplicate",
          shouldWake: false,
          update: { id: committed.update.id },
          events: [],
        });
        // Workflow-wake repair has its own ownership-independent dispatcher.
        // The sandbox reaper deliberately no longer scans this outbox: tying
        // inference recovery to sandbox ownership would strand self-hosted and
        // feature-disabled sessions.
        const repair = await activities.dispatchSessionWorkflowWakes();
        // The dispatcher is global, so an earlier test/session may contribute a
        // legitimate pending revision. Assert the dispatcher contract here;
        // the target session's one turn/model call below proves this specific
        // revision was delivered exactly once.
        expect(repair.failed).toBe(0);
        expect(repair.exhaustedBatchLimit).toBe(false);
        expect(repair.claimed).toBeGreaterThanOrEqual(1);
        expect(repair.signaled).toBe(repair.claimed);
        expect(repair.unconfirmed).toBe(0);
        // Signal acceptance can race the actual claim. Every receipt must be
        // either acknowledged or truthfully pending; the model/turn checks
        // below establish that this specific session actually executed.
        expect(repair.delivered + repair.pendingAdmission).toBe(repair.claimed);
        // The child result is delivered to exactly one system turn. The active
        // goal may then legitimately continue in its own goal turn, and the
        // global dispatcher may run other sessions on this worker, so wait on
        // this session's turns rather than the shared model's total call count.
        let observedSession: Awaited<ReturnType<typeof getSession>> | null = null;
        let observedTurns: Awaited<ReturnType<typeof listSessionTurns>> = [];
        await waitFor(
          async () => {
            const current = await getSession(dbClient.db, grant.workspaceId, session.id);
            observedSession = current;
            observedTurns = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
            return (
              observedTurns.some((turn) => turn.source === "system" && turn.finishedAt) &&
              (current?.status === "idle" || current?.status === "failed")
            );
          },
          {
            describe: () =>
              JSON.stringify({
                modelCalls: model.calls,
                status: observedSession?.status ?? null,
                activeTurnId: observedSession?.activeTurnId ?? null,
                turns: observedTurns.map((turn) => ({
                  source: turn.source,
                  status: turn.status,
                })),
              }),
          },
        );
        if (observedSession?.status === "failed") {
          const failedEvents = await listSessionEvents(
            dbClient.db,
            grant.workspaceId,
            session.id,
            0,
            500,
          );
          throw new Error(
            `repaired inference failed: ${JSON.stringify(
              failedEvents.filter((event) => event.type === "turn.failed"),
            )}`,
          );
        }

        const turns = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
        const systemTurns = turns.filter((turn) => turn.source === "system");
        expect(systemTurns).toHaveLength(1);
        expect(systemTurns[0]).toMatchObject({ status: "completed" });
        expect(turns.every((turn) => turn.source === "system" || turn.source === "goal")).toBe(
          true,
        );
        // Turn counts alone miss a duplicate model call inside the one system
        // turn. Attribute the shared model's requests instead: this session's
        // requests that are not goal continuations belong to the system turn,
        // which has finished, so exactly one inference consumed the update.
        const goalContinuationMarker = JSON.stringify(
          goalContinuationPrompt(goal, 1, null).split("\n")[0]!,
        ).slice(1, -1);
        expect(
          model.requests.filter((request) => {
            const serialized = JSON.stringify(request);
            return serialized.includes(session.id) && !serialized.includes(goalContinuationMarker);
          }),
        ).toHaveLength(1);
        expect(
          await listSessionSystemUpdatesForTurn(
            dbClient.db,
            grant.workspaceId,
            session.id,
            systemTurns[0]!.id,
          ),
        ).toHaveLength(1);
        expect(
          countOccurrences(
            JSON.stringify(
              await getSessionHistoryItems(dbClient.db, grant.workspaceId, session.id),
            ),
            input.summary,
          ),
        ).toBe(1);
        const durable = await listSessionEvents(dbClient.db, grant.workspaceId, session.id, 0, 500);
        expect(committedEventIds.every((id) => durable.some((event) => event.id === id))).toBe(
          true,
        );
        expect(committedEventIds.every((id) => live.every((event) => event.id !== id))).toBe(true);
        expect(live.some((event) => event.type === "turn.started")).toBe(true);
      } finally {
        unsubscribe();
        secondWorker.shutdown();
        await secondRun;
      }
    },
    integrationTimeoutMs,
  );

  test(
    "an accepted human Steer wake survives transport acceptance until its queued turn is claimed",
    async () => {
      const grant = await testGrant(dbClient.db, "human-steer-admission");
      const target = await createDurableSession(
        dbClient.db,
        grant,
        "idle target must retain accepted human direction",
      );
      const promptText = `accepted human steer ${crypto.randomUUID()}`;
      const steered = await submitTestHumanPrompt(dbClient.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: target.id,
        subjectId: grant.subjectId,
        text: promptText,
        resources: [],
        tools: [],
        operationKey: `human-steer-${crypto.randomUUID()}`,
        delivery: "steer",
        reasoningEffortFallback: "low",
      });
      const wakeRevision = steered.command.wakeRevision;
      const taskQueue = `durable-human-steer-${crypto.randomUUID()}`;
      const model = new ScriptedModel("accepted human Steer consumed once");
      const settings = testSettings({
        databaseUrl: services.databaseUrl,
        natsUrl: services.natsUrl,
        temporalHost: services.temporalHost,
        temporalTaskQueue: taskQueue,
      });
      const temporal = new Client({ connection });
      const workflowClient = sessionWorkflowClient(temporal, taskQueue, dbClient.db);
      const activities = createActivityTestHarness({
        settings,
        db: dbClient.db,
        bus,
        runtime: createProductionAgentRuntime({ model }),
        wakeSessionWorkflow: workflowClient.wakeSessionWorkflow,
      });
      const scope = {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: target.id,
        maxTurnsPerRun: 1,
      };

      // Temporal may accept both the first signal and a lost-response retry
      // before any worker polls this queue. Transport acceptance cannot consume
      // the durable wake while the human/API turn remains physically queued.
      const handle = await temporal.workflow.signalWithStart("sessionWorkflow", {
        taskQueue,
        workflowId: steered.turn.temporalWorkflowId,
        workflowIdReusePolicy: "ALLOW_DUPLICATE",
        args: [scope],
        signal: "sessionControl",
      });
      await temporal.workflow.signalWithStart("sessionWorkflow", {
        taskQueue,
        workflowId: steered.turn.temporalWorkflowId,
        workflowIdReusePolicy: "ALLOW_DUPLICATE",
        args: [scope],
        signal: "sessionControl",
      });
      expect(
        await markSessionWorkflowWakeDelivered(dbClient.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId: target.id,
          temporalWorkflowId: steered.turn.temporalWorkflowId,
          wakeRevision,
        }),
      ).toEqual({ action: "pending_admission", blocker: "pending_prompt_turn" });
      expect(await workflowWakeRow(admin, grant.workspaceId, target.id)).toMatchObject({
        wakeRevision,
        deliveredRevision: 0,
      });

      const beforeAdmissionRepair = await activities.dispatchSessionWorkflowWakes();
      expect(beforeAdmissionRepair.failed).toBe(0);
      expect(beforeAdmissionRepair.claimed).toBeGreaterThanOrEqual(1);
      expect(await workflowWakeRow(admin, grant.workspaceId, target.id)).toMatchObject({
        wakeRevision,
        deliveredRevision: 0,
      });

      const worker = await integrationWorker(nativeConnection, taskQueue, activities);
      const workerRun = worker.run();
      try {
        await handle.result();
        expect(model.calls).toBe(1);
        const turns = await listSessionTurns(dbClient.db, grant.workspaceId, target.id);
        expect(turns).toHaveLength(1);
        expect(turns[0]).toMatchObject({
          source: "user",
          status: "completed",
          prompt: promptText,
        });

        await waitFor(
          async () => {
            await activities.dispatchSessionWorkflowWakes();
            const row = await workflowWakeRow(admin, grant.workspaceId, target.id);
            return row?.deliveredRevision === wakeRevision;
          },
          {
            timeoutMs: 5_000,
            intervalMs: 100,
            describe: () => "admitted human Steer wake revision was not acknowledged",
          },
        );
        expect(model.calls).toBe(1);
      } finally {
        worker.shutdown();
        await workerRun;
      }
    },
    integrationTimeoutMs,
  );

  test(
    "an accepted idle Agent Steer wake survives duplicate delivery and continue-as-new until one newest-direction admission",
    async () => {
      const grant = await testGrant(dbClient.db, "idle-agent-steer-admission");
      const caller = await createDurableSession(
        dbClient.db,
        grant,
        "caller remains active while steering the target",
      );
      const callerPrompt = await submitTestHumanPrompt(dbClient.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: caller.id,
        subjectId: grant.subjectId,
        text: "own an attempt that can issue Agent Steer",
        resources: [],
        tools: [],
        operationKey: `idle-steer-caller-${crypto.randomUUID()}`,
        delivery: "send",
        reasoningEffortFallback: "low",
      });
      const callerAttemptId = crypto.randomUUID();
      const callerClaim = await claimSessionWorkForAttempt(dbClient.db, grant.workspaceId, {
        sessionId: caller.id,
        workflowId: callerPrompt.turn.temporalWorkflowId,
        workflowRunId: crypto.randomUUID(),
        attemptId: callerAttemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      if (callerClaim.action !== "claimed") throw new Error("Agent Steer caller was not claimed");
      const actor = {
        type: "agent_attempt" as const,
        sessionId: caller.id,
        turnId: callerClaim.turn.id,
        attemptId: callerAttemptId,
        executionGeneration: callerClaim.turn.executionGeneration,
      };
      const target = await createDurableSession(
        dbClient.db,
        grant,
        "idle target must admit only the newest Agent Steer",
        actor.sessionId,
      );
      const steer = (instruction: string) =>
        withWorkspaceSessionActivityRls(dbClient.db, grant.workspaceId, (db) =>
          steerAgentSessionInTransaction(db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            targetSessionId: target.id,
            actor,
            operationKey: crypto.randomUUID(),
            instruction,
          }),
        );
      const firstText = `superseded idle steer ${crypto.randomUUID()}`;
      const newestText = `accepted newest idle steer ${crypto.randomUUID()}`;
      const first = await steer(firstText);
      const firstWakeRevision = first.wakeRevision;
      if (firstWakeRevision === null) throw new Error("Agent Steer did not register a wake");
      const taskQueue = `durable-idle-agent-steer-${crypto.randomUUID()}`;
      const model = new ScriptedModel("newest idle Agent Steer consumed once");
      const settings = testSettings({
        databaseUrl: services.databaseUrl,
        natsUrl: services.natsUrl,
        temporalHost: services.temporalHost,
        temporalTaskQueue: taskQueue,
      });
      const temporal = new Client({ connection });
      const workflowClient = sessionWorkflowClient(temporal, taskQueue, dbClient.db);
      const activities = createActivityTestHarness({
        settings,
        db: dbClient.db,
        bus,
        runtime: createProductionAgentRuntime({ model }),
        wakeSessionWorkflow: workflowClient.wakeSessionWorkflow,
      });
      const scope = {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: target.id,
        maxTurnsPerRun: 1,
      };

      // Temporal accepts both the original signal and a lost-response retry
      // before any worker polls the task queue. Neither transport acceptance
      // may exhaust the Postgres wake while the Steer is still pending.
      const handle = await temporal.workflow.signalWithStart("sessionWorkflow", {
        taskQueue,
        workflowId: first.workflowId,
        workflowIdReusePolicy: "ALLOW_DUPLICATE",
        args: [scope],
        signal: "sessionControl",
      });
      await temporal.workflow.signalWithStart("sessionWorkflow", {
        taskQueue,
        workflowId: first.workflowId,
        workflowIdReusePolicy: "ALLOW_DUPLICATE",
        args: [scope],
        signal: "sessionControl",
      });
      expect(
        await markSessionWorkflowWakeDelivered(dbClient.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId: target.id,
          temporalWorkflowId: first.workflowId,
          wakeRevision: firstWakeRevision,
        }),
      ).toEqual({ action: "pending_admission", blocker: "pending_agent_steer" });

      const newest = await steer(newestText);
      const newestWakeRevision = newest.wakeRevision;
      if (newestWakeRevision === null)
        throw new Error("Newest Agent Steer did not register a wake");
      await temporal.workflow.signalWithStart("sessionWorkflow", {
        taskQueue,
        workflowId: newest.workflowId,
        workflowIdReusePolicy: "ALLOW_DUPLICATE",
        args: [scope],
        signal: "sessionControl",
      });
      expect(
        await markSessionWorkflowWakeDelivered(dbClient.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId: target.id,
          temporalWorkflowId: newest.workflowId,
          wakeRevision: firstWakeRevision,
        }),
      ).toEqual({ action: "pending_admission", blocker: "pending_agent_steer" });
      expect(
        await markSessionWorkflowWakeDelivered(dbClient.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId: target.id,
          temporalWorkflowId: newest.workflowId,
          wakeRevision: newestWakeRevision,
        }),
      ).toEqual({ action: "pending_admission", blocker: "pending_agent_steer" });
      expect(await workflowWakeRow(admin, grant.workspaceId, target.id)).toMatchObject({
        wakeRevision: newestWakeRevision,
        deliveredRevision: 0,
      });

      // Exercise the real bounded dispatcher while the workflow is still
      // unpolled. It may redeliver transport, but acknowledgement remains held.
      const beforeAdmissionRepair = await activities.dispatchSessionWorkflowWakes();
      expect(beforeAdmissionRepair.failed).toBe(0);
      expect(beforeAdmissionRepair.claimed).toBeGreaterThanOrEqual(1);
      expect(await workflowWakeRow(admin, grant.workspaceId, target.id)).toMatchObject({
        wakeRevision: newestWakeRevision,
        deliveredRevision: 0,
      });

      const worker = await integrationWorker(nativeConnection, taskQueue, activities);
      const workerRun = worker.run();
      try {
        await handle.result();
        expect(model.calls).toBe(1);
        const turns = await listSessionTurns(dbClient.db, grant.workspaceId, target.id);
        expect(turns).toHaveLength(1);
        expect(turns[0]).toMatchObject({ source: "system", status: "completed" });
        const updates = await agentSteerRows(admin, grant.workspaceId, target.id);
        expect(updates.find((update) => update.id === first.updateId)).toMatchObject({
          state: "superseded",
          deliveredTurnId: null,
        });
        expect(updates.find((update) => update.id === newest.updateId)).toMatchObject({
          state: "delivered",
          deliveredTurnId: turns[0]!.id,
        });
        expect(
          await listSessionSystemUpdatesForTurn(
            dbClient.db,
            grant.workspaceId,
            target.id,
            turns[0]!.id,
          ),
        ).toMatchObject([{ id: newest.updateId, kind: "agent_steer_instruction" }]);
        const events = await listSessionEvents(dbClient.db, grant.workspaceId, target.id, 0, 500);
        expect(events.filter((event) => event.type === "turn.started")).toHaveLength(1);
        const presentedUpdates = internalUpdatesFromModelRequest(model.requests[0]?.input);
        expect(JSON.stringify(presentedUpdates)).not.toContain(firstText);
        expect(presentedUpdates).toEqual([
          expect.objectContaining({
            id: newest.updateId,
            kind: "agent_steer_instruction",
            summary: newestText,
            payload: expect.objectContaining({
              type: "agent_steer_instruction",
              instruction: newestText,
            }),
          }),
        ]);

        const firstRun = temporal.workflow.getHandle(first.workflowId, handle.signaledRunId);
        const history = await firstRun.fetchHistory();
        expect(
          history.events?.some(
            (event) => event.workflowExecutionContinuedAsNewEventAttributes != null,
          ),
        ).toBe(true);

        // The claim consumed the instruction exactly once. The next due repair
        // may now acknowledge the same revision, even if it starts a no-op run
        // after the continue-as-new chain already closed.
        await waitFor(
          async () => {
            await activities.dispatchSessionWorkflowWakes();
            const row = await workflowWakeRow(admin, grant.workspaceId, target.id);
            return row?.deliveredRevision === newestWakeRevision;
          },
          {
            timeoutMs: 5_000,
            intervalMs: 100,
            describe: () => "admitted Agent Steer wake revision was not acknowledged",
          },
        );
        expect(model.calls).toBe(1);
        expect(await workflowWakeRow(admin, grant.workspaceId, target.id)).toMatchObject({
          wakeRevision: newestWakeRevision,
          deliveredRevision: newestWakeRevision,
        });
      } finally {
        worker.shutdown();
        await workerRun;
      }
    },
    integrationTimeoutMs,
  );

  test(
    "Pause reaches quiescence and physically stops the active attempt within two seconds",
    async () => {
      const grant = await testGrant(dbClient.db, "pause-quiescence");
      const session = await createDurableSession(
        dbClient.db,
        grant,
        "keep producing output until paused",
      );
      const initial = await submitTestHumanPrompt(dbClient.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: session.id,
        subjectId: grant.subjectId,
        text: "keep producing output until paused",
        resources: [],
        tools: [],
        operationKey: `pause-initial-${crypto.randomUUID()}`,
        delivery: "send",
        reasoningEffortFallback: "low",
      });
      const taskQueue = `durable-pause-quiescence-${crypto.randomUUID()}`;
      const model = new ScriptedModel([
        {
          id: "pause-long-running",
          chunks: Array.from({ length: 10_000 }, () => "working "),
          delayMs: 10,
        },
      ]);
      const settings = testSettings({
        databaseUrl: services.databaseUrl,
        natsUrl: services.natsUrl,
        temporalHost: services.temporalHost,
        temporalTaskQueue: taskQueue,
      });
      const temporal = new Client({ connection });
      const workflowClient = sessionWorkflowClient(temporal, taskQueue, dbClient.db);
      const activities = createActivityTestHarness({
        settings,
        db: dbClient.db,
        bus,
        runtime: createProductionAgentRuntime({ model }),
        wakeSessionWorkflow: workflowClient.wakeSessionWorkflow,
      });
      const worker = await integrationWorker(nativeConnection, taskQueue, activities);
      const workerRun = worker.run();
      await temporal.workflow.start("sessionWorkflow", {
        taskQueue,
        workflowId: initial.turn.temporalWorkflowId,
        args: [
          {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            sessionId: session.id,
          },
        ],
      });

      try {
        await waitFor(() => model.calls === 1);
        const pauseRequestedAt = performance.now();
        const paused = await controlHumanSessionWorkstream(
          {
            db: dbClient.db,
            bus,
            workflowClient: {
              requestSessionWorkflowWakeDispatch: async () => {
                const delivery = await activities.dispatchSessionWorkflowWakes();
                if (delivery.failed > 0 || delivery.exhaustedBatchLimit) {
                  throw new Error(`Pause wake delivery failed: ${JSON.stringify(delivery)}`);
                }
              },
            },
          },
          {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            sessionId: session.id,
            subjectId: grant.subjectId,
          },
          {
            action: "pause",
            reason: "strict physical-cancellation acceptance",
            clientEventId: `pause-quiescence-${crypto.randomUUID()}`,
          },
        );
        expect(paused.interruptionCount).toBe(1);
        expect(paused.effectiveControl.state).toBe("paused");
        let events: SessionEvent[] = [];
        await waitFor(
          async () => {
            events = await listSessionEvents(dbClient.db, grant.workspaceId, session.id, 0, 2_000);
            const state = await getSession(dbClient.db, grant.workspaceId, session.id);
            const quiesced = events.find(
              (event) =>
                event.type === "session.queue.changed" &&
                event.payload.operation === "attempt_quiesced",
            );
            return (
              state?.status === "idle" &&
              quiesced !== undefined &&
              events.some(
                (event) =>
                  event.type === "session.status.changed" &&
                  event.clientEventId ===
                    `opengeni:paused-recovery-settled:${quiesced.turnAttemptId}` &&
                  event.payload.status === "idle" &&
                  event.payload.reason === "paused_recovery_settled",
              )
            );
          },
          {
            timeoutMs: 2_000,
            intervalMs: 10,
            describe: () =>
              "Pause did not commit both quiescence and logical recovery within the 2s budget",
          },
        );
        expect(performance.now() - pauseRequestedAt).toBeLessThan(2_000);

        const pauseEvent = events.find((event) => event.type === "session.control.paused");
        const quiesced = events.find(
          (event) =>
            event.type === "session.queue.changed" &&
            event.payload.operation === "attempt_quiesced",
        );
        const parked = events.find(
          (event) =>
            event.type === "session.status.changed" &&
            event.clientEventId === `opengeni:paused-recovery-settled:${quiesced?.turnAttemptId}` &&
            event.payload.status === "idle" &&
            event.payload.reason === "paused_recovery_settled",
        );
        expect(pauseEvent).toBeDefined();
        expect(quiesced).toBeDefined();
        expect(parked).toBeDefined();
        expect(quiesced!.sequence).toBeGreaterThan(pauseEvent!.sequence);
        expect(parked!.sequence).toBeGreaterThan(quiesced!.sequence);
        expect(Date.parse(quiesced!.occurredAt) - Date.parse(pauseEvent!.occurredAt)).toBeLessThan(
          2_000,
        );
        expect(Date.parse(parked!.occurredAt) - Date.parse(pauseEvent!.occurredAt)).toBeLessThan(
          2_000,
        );
        expect(
          events.filter(
            (event) =>
              event.type === "agent.message.delta" &&
              event.turnId === quiesced!.turnId &&
              event.sequence > quiesced!.sequence,
          ),
        ).toHaveLength(0);
        expect(model.calls).toBe(1);
        expect(await getSession(dbClient.db, grant.workspaceId, session.id)).toMatchObject({
          status: "idle",
          activeTurnId: initial.turn.id,
          effectiveControl: { state: "paused" },
        });
        expect(await listSessionTurns(dbClient.db, grant.workspaceId, session.id)).toEqual([
          expect.objectContaining({
            id: initial.turn.id,
            status: "recovering",
            activeAttemptId: null,
          }),
        ]);
        expect(quiesced).toMatchObject({
          turnId: initial.turn.id,
          turnAttemptId: parked!.turnAttemptId,
        });
      } finally {
        worker.shutdown();
        await workerRun;
      }
    },
    integrationTimeoutMs,
  );

  test(
    "a real heartbeat timeout recovers and completes the same internal-update inference",
    async () => {
      const grant = await testGrant(dbClient.db, "worker-death");
      const session = await createDurableSession(
        dbClient.db,
        grant,
        "recover bundle after worker death",
      );
      const update = await addSessionSystemUpdate(
        dbClient.db,
        systemUpdateInput(grant, session.id, "worker-death:integration", 0),
      );
      if (update.reason === "session_cancelled") {
        throw new Error("expected a pending internal update");
      }
      await bus.publish(grant.workspaceId, session.id, update.events);

      const taskQueue = `durable-worker-death-${crypto.randomUUID()}`;
      const model = new ScriptedModel("recovered after worker death");
      const settings = testSettings({
        databaseUrl: services.databaseUrl,
        natsUrl: services.natsUrl,
        temporalHost: services.temporalHost,
        temporalTaskQueue: taskQueue,
      });
      const temporal = new Client({ connection });
      const workflowClient = sessionWorkflowClient(temporal, taskQueue, dbClient.db);
      const realActivities = createActivityTestHarness({
        settings,
        db: dbClient.db,
        bus,
        runtime: createProductionAgentRuntime({ model }),
        wakeSessionWorkflow: workflowClient.wakeSessionWorkflow,
      });
      let dispatches = 0;
      const activities = {
        ...realActivities,
        runAgentTurn: async (input: Parameters<typeof realActivities.runAgentTurn>[0]) => {
          dispatches += 1;
          if (dispatches === 1) {
            const claim = await claimSessionWorkForAttempt(dbClient.db, input.workspaceId, {
              sessionId: input.sessionId,
              workflowId: input.workflowId,
              workflowRunId: currentActivityContext()!.info.workflowExecution.runId,
              attemptId: input.attemptId,
              dispatchId: currentActivityContext()!.info.activityId,
              trigger: input.trigger,
            });
            if (claim.action !== "claimed") {
              return { status: "unclaimed", reason: claim.reason } as const;
            }
            return await hangWithoutHeartbeating();
          }
          return await realActivities.runAgentTurn(input);
        },
      };
      const worker = await integrationWorker(nativeConnection, taskQueue, activities);
      const workerRun = worker.run();
      const live: SessionEvent[] = [];
      const unsubscribe = await bus.subscribe(grant.workspaceId, session.id, (events) => {
        live.push(...events);
      });
      try {
        const handle = await temporal.workflow.signalWithStart("sessionWorkflow", {
          taskQueue,
          workflowId: update.temporalWorkflowId ?? `session-${session.id}`,
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [
            {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              sessionId: session.id,
            },
          ],
          signal: "queueChanged",
        });
        await handle.result();

        expect(dispatches).toBe(2);
        expect(model.calls).toBe(1);
        const [turn] = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
        expect(turn).toMatchObject({
          source: "system",
          status: "completed",
          executionGeneration: 2,
        });
        const events = await listSessionEvents(dbClient.db, grant.workspaceId, session.id, 0, 500);
        const recoveries = events.filter((event) => event.type === "turn.recovery.requested");
        expect(recoveries).toHaveLength(1);
        expect(recoveries[0]?.payload).toMatchObject({
          reason: "worker_death",
          redispatches: 1,
        });
        expect(events.filter((event) => event.type === "turn.started")).toHaveLength(1);
        expect(events.some((event) => event.type === "turn.failed")).toBe(false);
        expect(live.some((event) => event.id === recoveries[0]?.id)).toBe(true);
        expect(
          await listSessionSystemUpdatesForTurn(
            dbClient.db,
            grant.workspaceId,
            session.id,
            turn!.id,
          ),
        ).toHaveLength(1);
      } finally {
        unsubscribe();
        worker.shutdown();
        await workerRun;
      }
    },
    workerDeathTimeoutMs,
  );
});

async function requiredServices(): Promise<RequiredServices> {
  const databaseUrl = process.env.OPENGENI_TEST_DATABASE_URL;
  const natsUrl = process.env.OPENGENI_TEST_NATS_URL;
  const temporalHost = process.env.OPENGENI_TEST_TEMPORAL_HOST;
  const configured = [databaseUrl, natsUrl, temporalHost].filter(Boolean).length;
  if (configured !== 0 && configured !== 3) {
    throw new Error(
      "native integration requires OPENGENI_TEST_DATABASE_URL, OPENGENI_TEST_NATS_URL, and OPENGENI_TEST_TEMPORAL_HOST together",
    );
  }
  if (databaseUrl && natsUrl && temporalHost) {
    const migrationUrl = process.env.OPENGENI_TEST_DATABASE_ADMIN_URL ?? databaseUrl;
    return {
      databaseUrl,
      databaseAdminUrl: migrationUrl,
      natsUrl,
      temporalHost,
      migrate: async () => {
        await migrate(migrationUrl);
      },
      down: async () => undefined,
    };
  }
  const started = await startTestServices({ temporal: true });
  return { ...started, databaseAdminUrl: started.databaseUrl };
}

async function testGrant(
  db: ReturnType<typeof createDb>["db"],
  label: string,
): Promise<AccessGrant> {
  const id = crypto.randomUUID();
  const context = await bootstrapWorkspace(db, {
    accountExternalSource: "test:durable-queue-integration",
    accountExternalId: `account:${label}:${id}`,
    accountName: "Durable queue integration account",
    workspaceExternalSource: "test:durable-queue-integration",
    workspaceExternalId: `workspace:${label}:${id}`,
    workspaceName: "Durable queue integration workspace",
    subjectId: `test:durable-queue-integration:${label}:${id}`,
    subjectLabel: "Durable queue integration",
  });
  const grant = context.workspaceGrants[0];
  if (!grant) throw new Error("durable queue integration did not create a workspace grant");
  return grant;
}

async function createDurableSession(
  db: ReturnType<typeof createDb>["db"],
  grant: AccessGrant,
  initialMessage: string,
  parentSessionId?: string,
) {
  return await createSession(db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    parentSessionId,
    initialMessage,
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
}

async function workflowWakeRow(sql: postgres.Sql, workspaceId: string, sessionId: string) {
  const [row] = await sql<
    Array<{ wake_revision: string | number; delivered_revision: string | number }>
  >`
    select wake_revision, delivered_revision
    from session_workflow_wake_outbox
    where workspace_id = ${workspaceId}::uuid and session_id = ${sessionId}::uuid
    limit 1
  `;
  return row
    ? {
        wakeRevision: Number(row.wake_revision),
        deliveredRevision: Number(row.delivered_revision),
      }
    : null;
}

async function agentSteerRows(sql: postgres.Sql, workspaceId: string, sessionId: string) {
  const rows = await sql<Array<{ id: string; state: string; delivered_turn_id: string | null }>>`
    select id, state, delivered_turn_id
    from session_system_updates
    where workspace_id = ${workspaceId}::uuid
      and session_id = ${sessionId}::uuid
      and kind = 'agent_steer_instruction'
  `;
  return rows.map((row) => ({
    id: row.id,
    state: row.state,
    deliveredTurnId: row.delivered_turn_id,
  }));
}

function systemUpdateInput(
  grant: AccessGrant,
  sessionId: string,
  groupingKey: string,
  index: number,
) {
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId,
    kind: "child_terminal_result" as const,
    classification: "success" as const,
    sourceId: `child-${index}`,
    dedupeKey: `${groupingKey}:child-${index}`,
    summary: `Child ${index} completed`,
    payload: {
      type: "child_terminal_result" as const,
      childSessionId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      status: "idle" as const,
    },
    lineage: { childIndex: index },
  };
}

function neutralSystemUpdateInput(
  grant: AccessGrant,
  sessionId: string,
  groupingKey: string,
  index: number,
) {
  const operationId = crypto.randomUUID();
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId,
    kind: "agent_message" as const,
    classification: "info" as const,
    sourceId: `notice-${index}`,
    dedupeKey: `${groupingKey}:notice-${index}`,
    summary: `Ordinary notice ${index}`,
    payload: {
      type: "agent_message" as const,
      text: `Ordinary notice ${index}`,
      operationId,
    },
  };
}

function sessionWorkflowClient(
  temporal: Client,
  taskQueue: string,
  db: ReturnType<typeof createDb>["db"],
) {
  return {
    wakeSessionWorkflow: async (input: {
      accountId: string;
      workspaceId: string;
      sessionId: string;
      workflowId: string;
      wakeRevision: number;
      interruptionRequested?: boolean;
    }) => {
      await temporal.workflow.signalWithStart("sessionWorkflow", {
        taskQueue,
        workflowId: input.workflowId,
        workflowIdReusePolicy: "ALLOW_DUPLICATE",
        args: [
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
          },
        ],
        signal: input.interruptionRequested ? "sessionControl" : "queueChanged",
      });
      return await markSessionWorkflowWakeDelivered(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        temporalWorkflowId: input.workflowId,
        wakeRevision: input.wakeRevision,
      });
    },
    signalSessionControl: async (input: {
      accountId: string;
      workspaceId: string;
      sessionId: string;
      eventId: string;
      workflowId: string;
    }) => {
      await temporal.workflow.signalWithStart("sessionWorkflow", {
        taskQueue,
        workflowId: input.workflowId,
        workflowIdReusePolicy: "ALLOW_DUPLICATE",
        args: [
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
          },
        ],
        signal: "sessionControl",
        signalArgs: [input.eventId],
      });
    },
    signalSessionAttemptQuiesced: async (proof: {
      accountId: string;
      workspaceId: string;
      sessionId: string;
      attemptId: string;
      workflowId: string;
      workflowRunId: string;
      activityId: string;
    }) => {
      await temporal.workflow.signalWithStart("sessionWorkflow", {
        taskQueue,
        workflowId: proof.workflowId,
        workflowIdReusePolicy: "ALLOW_DUPLICATE",
        args: [
          {
            accountId: proof.accountId,
            workspaceId: proof.workspaceId,
            sessionId: proof.sessionId,
          },
        ],
        signal: "sessionAttemptQuiesced",
        signalArgs: [proof],
      });
    },
  };
}

async function installQuiescenceReceiptFault(
  admin: postgres.Sql,
  sessionId: string,
  failures: number,
): Promise<{ attempts: () => Promise<number>; drop: () => Promise<void> }> {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
  const sequence = `quiescence_fault_seq_${suffix}`;
  const triggerFunction = `quiescence_fault_fn_${suffix}`;
  const trigger = `quiescence_fault_tr_${suffix}`;
  await admin.unsafe(`
    create sequence public.${sequence};
    create function public.${triggerFunction}()
    returns trigger
    language plpgsql
    security definer
    set search_path = pg_catalog, public
    as $function$
    declare
      fault_attempt bigint;
    begin
      if new.session_id = '${sessionId}'::uuid
         and old.quiesced_at is null
         and new.quiesced_at is not null then
        fault_attempt := nextval('public.${sequence}');
        if fault_attempt <= ${failures} then
          raise exception using
            errcode = '40001',
            message = 'injected quiescence receipt serialization failure';
        end if;
      end if;
      return new;
    end
    $function$;
    create trigger ${trigger}
    before update of quiesced_at on public.session_turn_attempts
    for each row execute function public.${triggerFunction}();
  `);
  return {
    attempts: async () => {
      const [row] = await admin.unsafe<Array<{ last_value: string | number }>>(
        `select last_value from public.${sequence}`,
      );
      return Number(row?.last_value ?? 0);
    },
    drop: async () => {
      await admin
        .unsafe(`
          drop trigger if exists ${trigger} on public.session_turn_attempts;
          drop function if exists public.${triggerFunction}();
          drop sequence if exists public.${sequence};
        `)
        .catch(() => undefined);
    },
  };
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function internalUpdatesFromModelRequest(input: unknown): unknown[] {
  if (!Array.isArray(input)) throw new Error("internal update model input is not an array");
  const message = input.find(
    (item) =>
      item !== null &&
      typeof item === "object" &&
      "role" in item &&
      item.role === "system" &&
      "content" in item &&
      typeof item.content === "string" &&
      item.content.startsWith("[Opengeni internal updates]\n"),
  );
  if (message === undefined || !("content" in message) || typeof message.content !== "string") {
    throw new Error("internal update model input has no system update message");
  }
  const payloadStart = message.content.indexOf('{"updates":');
  if (payloadStart < 0) throw new Error("internal update system message has no JSON payload");
  const payload: unknown = JSON.parse(message.content.slice(payloadStart));
  if (
    payload === null ||
    typeof payload !== "object" ||
    !("updates" in payload) ||
    !Array.isArray(payload.updates)
  ) {
    throw new Error("internal update system message has an invalid update batch");
  }
  return payload.updates;
}

async function integrationWorker(
  temporalConnection: NativeConnection,
  taskQueue: string,
  activities: Record<string, (...args: any[]) => Promise<unknown>>,
): Promise<{ run: () => Promise<void>; shutdown: () => void }> {
  const { runAgentTurn, ...controlActivities } = activities;
  if (!runAgentTurn) throw new Error("turn activity is missing from the integration harness");
  const [control, turns] = await Promise.all([
    Worker.create({
      connection: temporalConnection,
      namespace: "default",
      taskQueue,
      workflowsPath: new URL("../../apps/worker/src/workflows.ts", import.meta.url).pathname,
      activities: controlActivities,
      maxConcurrentActivityTaskExecutions: CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES,
    }),
    Worker.create({
      connection: temporalConnection,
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

function integrationTurnTuner() {
  return createTurnWorkerTuner({
    memorySnapshot: () => ({
      currentBytes: 256 * 1024 * 1024,
      limitBytes: 4 * 1024 * 1024 * 1024,
      source: "cgroup-v2",
    }),
  }).tuner;
}

async function hangWithoutHeartbeating(): Promise<{ status: "cancelled" }> {
  await new Promise<void>((resolve) => {
    const signal = currentActivityContext()?.cancellationSignal;
    if (!signal || signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
  return { status: "cancelled" };
}
