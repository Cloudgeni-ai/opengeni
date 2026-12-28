import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import postgres from "postgres";
import type { AccessGrant } from "@opengeni/contracts";
import {
  applySessionTurnSettlement,
  bootstrapWorkspace,
  createDb,
  createSession,
  getSession,
  getSessionHistoryItems,
  listSessionEvents,
  listSessionTurns,
  mutateSessionControlInTransaction,
  withWorkspaceSessionActivityRls,
} from "@opengeni/db";
import { createNatsEventBus, type EventBus } from "@opengeni/events";
import { createObservability } from "@opengeni/observability";
import { createWorkerServiceLifecycle } from "../../apps/worker/src/worker-service-lifecycle";
import { createWorkerWorkflowSignaler } from "../../apps/worker/src/index";
import {
  resolveWorkerShutdownTiming,
  temporalWorkerShutdownOptions,
} from "../../apps/worker/src/worker-shutdown";
import { createProductionAgentRuntime } from "@opengeni/runtime";
import { createTurnToolCancellationController } from "../../packages/runtime/src/sandbox/turn-tool-cancellation";
import {
  assistantMessage,
  functionCall,
  ScriptedModel,
  type ScriptedModelStep,
} from "@opengeni/testing/scripted-model";
import { latestStatus } from "@opengeni/testing/assertions";
import { startTestMcpServer } from "@opengeni/testing/mcp";
import { startTestServices, type TestServices } from "@opengeni/testing/compose";
import { testSettings } from "@opengeni/testing/settings";
import { waitFor } from "@opengeni/testing/process";
import { postUserMessageTurn } from "@opengeni/core";
import type { SessionWorkflowClient } from "../../apps/api/src/app";
import { createActivityTestHarness } from "../../apps/worker/src/activities";
import { currentActivityContext } from "../../apps/worker/src/activities/streaming";
import {
  CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES,
  createTurnWorkerTuner,
} from "../../apps/worker/src/concurrency";
import { turnTaskQueue } from "../../apps/worker/src/workflows/activities";
import { submitTestHumanPrompt } from "./helpers/session-control";
import { createOrchestratorSessionSignals } from "@opengeni/orchestrator";
import {
  orchestratorTestBackend,
  orchestratorTestDatabaseAt,
  postgresSessionClient,
  postgresTestWorker,
  type OrchestratorTestDatabase,
} from "./helpers/orchestrator";

// OPENGENI_ORCHESTRATOR=postgres runs these restarts against the Postgres
// orchestrator (docs/postgres-orchestrator.md) instead of Temporal.
const backend = orchestratorTestBackend();
let orchestratorDatabase: OrchestratorTestDatabase | undefined;

// Proves the campaign's robustness contract: a worker rollout restart
// (graceful SIGTERM shutdown) mid-turn must not produce a failed session.
// The in-flight turn checkpoints, re-queues, and a second worker resumes it
// from persisted conversation truth — without re-executing side effects the
// first attempt already performed.
describe("worker restart resilience", () => {
  let services: TestServices;
  let dbClient: ReturnType<typeof createDb>;
  let bus: EventBus;
  let connection: Connection;
  let nativeConnection: NativeConnection;

  beforeAll(async () => {
    services = await startTestServices({ temporal: backend === "temporal" });
    await services.migrate();
    dbClient = createDb(services.databaseUrl);
    bus = await createNatsEventBus(services.natsUrl);
    if (backend === "postgres") {
      orchestratorDatabase = orchestratorTestDatabaseAt(services.databaseUrl, dbClient.db);
      return;
    }
    connection = await Connection.connect({ address: services.temporalHost });
    nativeConnection = await NativeConnection.connect({
      address: services.temporalHost,
    });
  }, 300_000);

  afterAll(async () => {
    await orchestratorDatabase?.close();
    await connection?.close();
    await nativeConnection?.close();
    await bus?.close();
    await dbClient?.close();
    await services?.down();
  }, 60_000);

  test("stalled cleanup hands a concurrent checkpointed turn to a healthy worker", async () => {
    const grant = await testGrant();
    const mcp = startTestMcpServer();
    const taskQueue = `worker-restart-${crypto.randomUUID()}`;
    const model = new ScriptedModel([
      // Model call 1: completes and triggers a side-effectful MCP tool call,
      // so the turn has checkpointed progress before the restart.
      {
        id: "restart-call-1",
        output: [
          functionCall("docs__search_documents", { query: "current state" }, "call-restart-1"),
        ],
      },
      // Model call 2: streams far longer than the test; the worker shuts down
      // while this response is in flight, so it is the lost model step.
      {
        id: "restart-call-2",
        chunks: Array.from({ length: 10_000 }, () => "tick "),
        delayMs: 50,
        outputText: "never finished",
      },
      // Model call 3: the resumed attempt's response on the second worker.
      {
        id: "restart-call-3",
        outputText: "resumed and finished",
        chunks: ["resumed ", "and ", "finished"],
      },
    ]);
    const settings = testSettings({
      databaseUrl: services.databaseUrl,
      natsUrl: services.natsUrl,
      temporalHost: services.temporalHost,
      temporalTaskQueue: taskQueue,
      mcpServers: [
        {
          id: "docs",
          name: "Document Search",
          url: mcp.url,
          allowedTools: ["search_documents"],
          cacheToolsList: false,
        },
      ],
    });
    const activities = createActivityTestHarness({
      settings,
      db: dbClient.db,
      bus,
      runtime: createProductionAgentRuntime({ model }),
    });
    const session = await createSession(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "do the work",
      resources: [],
      tools: [{ kind: "mcp", id: "docs" }],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const workflowId = `session-${session.id}`;
    const accepted = await submitTestHumanPrompt(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
      text: "do the work",
      resources: [],
      tools: [{ kind: "mcp", id: "docs" }],
      delivery: "send",
      reasoningEffortFallback: settings.openaiReasoningEffort,
    });

    const cleanupModel = new ScriptedModel([
      { id: "cleanup-completed", outputText: "done", chunks: ["done"] },
    ]);
    let releaseCleanup!: () => void;
    const blockedCleanup = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    let cleanupEntered = false;
    let lifecycle!: ReturnType<typeof createWorkerServiceLifecycle>;
    const cleanupRuntime = createProductionAgentRuntime({ model: cleanupModel });
    const cleanupFence = createTurnToolCancellationController();
    cleanupFence.waitForQuiescence = async () => {
      cleanupEntered = true;
      await blockedCleanup;
    };
    const cleanupActivities = createActivityTestHarness({
      settings,
      db: dbClient.db,
      bus,
      turnFinalizationTimeoutMs: 25,
      requestWorkerDrain: () => {
        expect(cleanupEntered).toBe(true);
        expect(lifecycle.drain("stalled turn finalization")).toBe(true);
      },
      runtime: {
        ...cleanupRuntime,
        buildAgent: (...args) => {
          const agent = cleanupRuntime.buildAgent(...args);
          args[2]?.onToolCancellationFence?.(cleanupFence);
          return agent;
        },
      },
    });
    const selectedActivities = {
      ...activities,
      runAgentTurn: (input: Parameters<typeof activities.runAgentTurn>[0]) =>
        input.sessionId === session.id
          ? activities.runAgentTurn(input)
          : cleanupActivities.runAgentTurn(input),
    };
    const firstWorker = await restartTestWorker(nativeConnection, taskQueue, selectedActivities);
    const firstRun = firstWorker.run();
    const client = sessionClient(connection, dbClient);
    const handle = await client.workflow.start("sessionWorkflow", {
      taskQueue,
      workflowId,
      args: [
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId: session.id,
        },
      ],
    });

    // Wait until the side effect ran, its progress was checkpointed to items,
    // and the second (slow) model call is in flight — then pull the plug.
    await waitFor(() => mcp.calls.length === 1);
    await waitFor(
      async () =>
        (await getSessionHistoryItems(dbClient.db, grant.workspaceId, session.id)).length > 0,
    );
    await waitFor(() => model.calls === 2);
    const observability = createObservability(settings, { component: "worker-turn" });
    lifecycle = createWorkerServiceLifecycle({
      role: "turn",
      worker: firstWorker,
      observability,
      closeOwnedResources: async () => {},
    });
    // A second session finishes its work and then holds its cleanup open. Use
    // the production stage monitor and host lifecycle with a shorter test clock.
    const cleanupSession = await createSession(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "cleanup peer",
      resources: [],
      tools: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await submitTestHumanPrompt(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: cleanupSession.id,
      subjectId: grant.subjectId,
      text: "cleanup peer",
      resources: [],
      tools: [],
      delivery: "send",
      reasoningEffortFallback: settings.openaiReasoningEffort,
    });
    const cleanupHandle = await client.workflow.start("sessionWorkflow", {
      taskQueue,
      workflowId: `session-${cleanupSession.id}`,
      args: [
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId: cleanupSession.id,
        },
      ],
    });
    await waitFor(() => cleanupEntered);
    await waitFor(() => lifecycle.state() === "draining");
    // The ordinary peer must checkpoint before the stalled writer is released.
    await waitFor(
      async () =>
        (await getSession(dbClient.db, grant.workspaceId, session.id))?.status === "recovering",
    );
    expect(cleanupModel.calls).toBe(1);
    releaseCleanup();
    await firstRun;
    expect((await getSession(dbClient.db, grant.workspaceId, cleanupSession.id))?.status).toBe(
      "idle",
    );

    // Between workers the same logical turn is recoverable, not converted into
    // queue work and not failed.
    const recovering = await getSession(dbClient.db, grant.workspaceId, session.id);
    expect(recovering?.status).toBe("recovering");
    const turnsAfterShutdown = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
    expect(turnsAfterShutdown.map((turn) => turn.status)).toEqual(["recovering"]);
    expect(turnsAfterShutdown[0]?.id).toBe(accepted.turn.id);
    const eventsAfterShutdown = await listSessionEvents(
      dbClient.db,
      grant.workspaceId,
      session.id,
      0,
      200,
    );
    expect(eventsAfterShutdown.some((event) => event.type === "turn.recovery.requested")).toBe(
      true,
    );
    expect(eventsAfterShutdown.some((event) => event.type === "turn.failed")).toBe(false);

    const secondWorker = await restartTestWorker(nativeConnection, taskQueue, activities);
    const secondRun = secondWorker.run();
    try {
      await Promise.all([handle.result(), cleanupHandle.result()]);
    } finally {
      secondWorker.shutdown();
      await secondRun;
      mcp.close();
    }

    const resumed = await getSession(dbClient.db, grant.workspaceId, session.id);
    expect(resumed?.status).toBe("idle");
    const turns = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
    expect(turns.map((turn) => turn.status)).toEqual(["completed"]);
    expect(turns[0]?.metadata?.workerDeathRedispatches ?? 0).toBe(0);
    const events = await listSessionEvents(dbClient.db, grant.workspaceId, session.id, 0, 500);
    expect(events.some((event) => event.type === "turn.failed")).toBe(false);
    expect(events.filter((event) => event.type === "turn.recovery.requested")).toHaveLength(1);
    expect(latestStatus(events)).toBe("idle");
    // The new attempt receives the same canonical conversation truth, without
    // a fabricated recovery message.
    expect(model.calls).toBe(3);
    const resumeRequest = JSON.stringify(
      (model.requests.at(-1) as { input?: unknown })?.input ?? "",
    );
    expect(resumeRequest).toContain("do the work");
    expect(resumeRequest).toContain("call-restart-1");
    // ...and did not blindly replay the already-executed side effect.
    expect(mcp.calls).toEqual([{ tool: "search_documents", args: { query: "current state" } }]);
    expect(
      events.some(
        (event) =>
          event.type === "agent.message.completed" &&
          JSON.stringify(event.payload).includes("resumed and finished"),
      ),
    ).toBe(true);
  }, 180_000);

  test("physical database loss during a streamed write resumes the same turn without repeating its completed tool", async () => {
    const grant = await testGrant();
    const mcp = startTestMcpServer();
    const taskQueue = `database-loss-${crypto.randomUUID()}`;
    const model = new ScriptedModel([
      {
        id: "db-tool",
        output: [functionCall("docs__search_documents", { query: "retained" }, "db-tool-call")],
      },
      {
        id: "db-interrupted",
        chunks: Array.from({ length: 10_000 }, () => "dropped "),
        delayMs: 50,
      },
      { id: "db-resumed", outputText: "recovered database write", chunks: ["recovered"] },
    ]);
    const settings = testSettings({
      databaseUrl: services.databaseUrl,
      natsUrl: services.natsUrl,
      temporalHost: services.temporalHost,
      temporalTaskQueue: taskQueue,
      mcpServers: [
        {
          id: "docs",
          name: "Documents",
          url: mcp.url,
          allowedTools: ["search_documents"],
          cacheToolsList: false,
        },
      ],
    });
    const signaler = await testWorkflowSignaler(settings, dbClient);
    const activities = createActivityTestHarness({
      settings,
      db: dbClient.db,
      bus,
      runtime: createProductionAgentRuntime({ model }),
      wakeSessionWorkflow: signaler.wakeSessionWorkflow,
      signalSessionAttemptQuiesced: signaler.signalSessionAttemptQuiesced,
      inspectSessionAttemptActivity: signaler.inspectSessionAttemptActivity,
    });
    const session = await createSession(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "retain progress after database loss",
      resources: [],
      tools: [{ kind: "mcp", id: "docs" }],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const accepted = await submitTestHumanPrompt(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
      text: "retain progress after database loss",
      resources: [],
      tools: [{ kind: "mcp", id: "docs" }],
      delivery: "send",
      reasoningEffortFallback: settings.openaiReasoningEffort,
    });
    const admin = postgres(services.databaseUrl, { max: 1 });
    const lockKey = Math.floor(Math.random() * 0x3fffffff);
    const functionName = `test_db_loss_${lockKey}`;
    const triggerName = `test_db_loss_${lockKey}`;
    let worker: Awaited<ReturnType<typeof restartTestWorker>> | undefined;
    let run: Promise<void> | undefined;
    try {
      // Identify the exact session's in-flight INSERT through a transaction
      // advisory lock, then terminate its real backend while it is sleeping.
      // This never fabricates a transport error or retries an INSERT directly.
      await admin.unsafe(`CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.session_id = '${session.id}'::uuid AND NEW.type = 'agent.message.delta' THEN
          PERFORM pg_advisory_xact_lock(6789, ${lockKey});
          PERFORM pg_sleep(30);
        END IF; RETURN NEW; END $$;
        CREATE TRIGGER ${triggerName} BEFORE INSERT ON session_events
        FOR EACH ROW EXECUTE FUNCTION ${functionName}();`);
      worker = await restartTestWorker(nativeConnection, taskQueue, activities);
      run = worker.run();
      const handle = await sessionClient(connection, dbClient).workflow.start("sessionWorkflow", {
        taskQueue,
        workflowId: `session-${session.id}`,
        args: [
          { accountId: grant.accountId, workspaceId: grant.workspaceId, sessionId: session.id },
        ],
      });
      let pid: number | undefined;
      await waitFor(
        async () => {
          const [owner] = await admin`
          select activity.pid from pg_locks lock join pg_stat_activity activity on activity.pid = lock.pid
          where lock.locktype = 'advisory' and lock.classid = 6789 and lock.objid = ${lockKey}
            and lock.granted and activity.datname = current_database() and activity.wait_event = 'PgSleep'
        `;
          pid = owner?.pid;
          return pid !== undefined;
        },
        { timeoutMs: 15_000, intervalMs: 10 },
      );
      expect(model.calls).toBe(2);
      expect((await admin`select pg_terminate_backend(${pid!}) as terminated`)[0]?.terminated).toBe(
        true,
      );
      await admin.unsafe(
        `DROP TRIGGER ${triggerName} ON session_events; DROP FUNCTION ${functionName}();`,
      );
      await handle.result();
      // Workflow runs can close while waiting for a physical exit receipt.
      // Exercise the ordinary durable wake dispatcher, not a fabricated prompt.
      await waitFor(
        async () => {
          await activities.dispatchSessionWorkflowWakes();
          const turns = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
          return turns[0]?.status === "completed" || turns[0]?.status === "failed";
        },
        { timeoutMs: 30_000, intervalMs: 50 },
      );
      const turns = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({
        id: accepted.turn.id,
        triggerEventId: accepted.accepted.id,
        status: "completed",
        executionGeneration: 2,
      });
      const events = await listSessionEvents(dbClient.db, grant.workspaceId, session.id, 0, 500);
      expect(events.filter((event) => event.type === "turn.failed")).toHaveLength(0);
      expect(events.filter((event) => event.type === "turn.recovery.requested")).toHaveLength(1);
      expect(model.calls).toBe(3);
      expect(mcp.calls).toEqual([{ tool: "search_documents", args: { query: "retained" } }]);
      expect(JSON.stringify(model.requests.at(-1)?.input)).toContain("db-tool-call");
      expect((await getSession(dbClient.db, grant.workspaceId, session.id))?.status).toBe("idle");
    } finally {
      await admin.unsafe(
        `DROP TRIGGER IF EXISTS ${triggerName} ON session_events; DROP FUNCTION IF EXISTS ${functionName}();`,
      );
      worker?.shutdown();
      await run;
      await admin.end({ timeout: 1 });
      await signaler.close();
      mcp.close();
    }
  }, 180_000);

  test("database loss after the reply was committed settles the recovered turn without answering again", async () => {
    const grant = await testGrant();
    const taskQueue = `committed-reply-${crypto.randomUUID()}`;
    const model = new ScriptedModel([
      { id: "committed-reply", outputText: "first answer", chunks: ["first ", "answer"] },
      // Only a recovered attempt that runs the model again reaches this step.
      { id: "repeated-reply", outputText: "second answer", chunks: ["second ", "answer"] },
    ]);
    const settings = testSettings({
      databaseUrl: services.databaseUrl,
      natsUrl: services.natsUrl,
      temporalHost: services.temporalHost,
      temporalTaskQueue: taskQueue,
    });
    const signaler = await testWorkflowSignaler(settings, dbClient);
    const activities = createActivityTestHarness({
      settings,
      db: dbClient.db,
      bus,
      runtime: createProductionAgentRuntime({ model }),
      wakeSessionWorkflow: signaler.wakeSessionWorkflow,
      signalSessionAttemptQuiesced: signaler.signalSessionAttemptQuiesced,
      inspectSessionAttemptActivity: signaler.inspectSessionAttemptActivity,
    });
    const session = await createSession(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "answer exactly once",
      resources: [],
      tools: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const accepted = await submitTestHumanPrompt(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
      text: "answer exactly once",
      resources: [],
      tools: [],
      delivery: "send",
      reasoningEffortFallback: settings.openaiReasoningEffort,
    });
    const admin = postgres(services.databaseUrl, { max: 1 });
    const lockKey = Math.floor(Math.random() * 0x3fffffff);
    const functionName = `test_reply_loss_${lockKey}`;
    const triggerName = `test_reply_loss_${lockKey}`;
    let worker: Awaited<ReturnType<typeof restartTestWorker>> | undefined;
    let run: Promise<void> | undefined;
    try {
      // The reply is committed with its response; the settlement that would
      // complete the turn then loses its database backend (a restart or a
      // failover), so the attempt ends before the turn settles.
      await admin.unsafe(`CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.session_id = '${session.id}'::uuid AND NEW.type = 'turn.completed' THEN
          PERFORM pg_advisory_xact_lock(6790, ${lockKey});
          PERFORM pg_sleep(30);
        END IF; RETURN NEW; END $$;
        CREATE TRIGGER ${triggerName} BEFORE INSERT ON session_events
        FOR EACH ROW EXECUTE FUNCTION ${functionName}();`);
      worker = await restartTestWorker(nativeConnection, taskQueue, activities);
      run = worker.run();
      const handle = await sessionClient(connection, dbClient).workflow.start("sessionWorkflow", {
        taskQueue,
        workflowId: `session-${session.id}`,
        args: [
          { accountId: grant.accountId, workspaceId: grant.workspaceId, sessionId: session.id },
        ],
      });
      let pid: number | undefined;
      await waitFor(
        async () => {
          const [owner] = await admin`
          select activity.pid from pg_locks lock join pg_stat_activity activity on activity.pid = lock.pid
          where lock.locktype = 'advisory' and lock.classid = 6790 and lock.objid = ${lockKey}
            and lock.granted and activity.datname = current_database() and activity.wait_event = 'PgSleep'
        `;
          pid = owner?.pid;
          return pid !== undefined;
        },
        { timeoutMs: 15_000, intervalMs: 10 },
      );
      expect(model.calls).toBe(1);
      const committed = await listSessionEvents(dbClient.db, grant.workspaceId, session.id, 0, 500);
      expect(
        committed.filter(
          (event) =>
            event.type === "agent.message.completed" &&
            (event.payload as { text?: unknown }).text === "first answer",
        ),
      ).toHaveLength(1);
      expect((await admin`select pg_terminate_backend(${pid!}) as terminated`)[0]?.terminated).toBe(
        true,
      );
      await admin.unsafe(
        `DROP TRIGGER ${triggerName} ON session_events; DROP FUNCTION ${functionName}();`,
      );
      await handle.result();
      await waitFor(
        async () => {
          await activities.dispatchSessionWorkflowWakes();
          const turns = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
          return turns[0]?.status === "completed" || turns[0]?.status === "failed";
        },
        { timeoutMs: 30_000, intervalMs: 50 },
      );
      const turns = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({
        id: accepted.turn.id,
        status: "completed",
        executionGeneration: 2,
      });
      const events = await listSessionEvents(dbClient.db, grant.workspaceId, session.id, 0, 500);
      expect(events.filter((event) => event.type === "turn.recovery.requested")).toHaveLength(1);
      // The recovered attempt finds the committed answer and settles the turn
      // with it: the model is not asked again and the person sees one reply.
      expect(model.calls).toBe(1);
      const replies = events.filter(
        (event) =>
          event.type === "agent.message.completed" &&
          (event.turnAssociation ?? "current") === "current" &&
          !event.duplicateOfEventId,
      );
      expect(replies.map((event) => (event.payload as { text?: unknown }).text)).toEqual([
        "first answer",
      ]);
      const completed = events.filter((event) => event.type === "turn.completed");
      expect(completed).toHaveLength(1);
      expect(completed[0]?.payload).toMatchObject({ output: "first answer" });
      expect(latestStatus(events)).toBe("idle");
      expect((await getSession(dbClient.db, grant.workspaceId, session.id))?.status).toBe("idle");
    } finally {
      await admin.unsafe(
        `DROP TRIGGER IF EXISTS ${triggerName} ON session_events; DROP FUNCTION IF EXISTS ${functionName}();`,
      );
      worker?.shutdown();
      await run;
      await admin.end({ timeout: 1 });
      await signaler.close();
    }
  }, 180_000);

  // Every write of the `unsaved` response's reply to conversation history
  // loses its database backend, so that reply is never in history: it must
  // never be shown either, and the recovered attempt answers once.
  const expectUnsavedReplyNeverShown = async (unsaved: ScriptedModelStep) => {
    const grant = await testGrant();
    const taskQueue = `reply-history-${crypto.randomUUID()}`;
    const model = new ScriptedModel([
      unsaved,
      // The recovered attempt's reply, when the first one never became durable.
      { id: "recovered-reply", outputText: "second answer", chunks: ["second ", "answer"] },
    ]);
    const settings = testSettings({
      databaseUrl: services.databaseUrl,
      natsUrl: services.natsUrl,
      temporalHost: services.temporalHost,
      temporalTaskQueue: taskQueue,
    });
    const signaler = await testWorkflowSignaler(settings, dbClient);
    const activities = createActivityTestHarness({
      settings,
      db: dbClient.db,
      bus,
      runtime: createProductionAgentRuntime({ model }),
      wakeSessionWorkflow: signaler.wakeSessionWorkflow,
      signalSessionAttemptQuiesced: signaler.signalSessionAttemptQuiesced,
      inspectSessionAttemptActivity: signaler.inspectSessionAttemptActivity,
    });
    const session = await createSession(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "answer exactly once",
      resources: [],
      tools: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const accepted = await submitTestHumanPrompt(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
      text: "answer exactly once",
      resources: [],
      tools: [],
      delivery: "send",
      reasoningEffortFallback: settings.openaiReasoningEffort,
    });
    const admin = postgres(services.databaseUrl, { max: 1 });
    const lockKey = Math.floor(Math.random() * 0x3fffffff);
    const functionName = `test_reply_history_${lockKey}`;
    const triggerName = `test_reply_history_${lockKey}`;
    let worker: Awaited<ReturnType<typeof restartTestWorker>> | undefined;
    let run: Promise<void> | undefined;
    try {
      // Every write of the first reply's conversation-history row loses its
      // database backend (a restart or a failover), so that row never
      // commits. Whatever committed alongside it is lost with it.
      await admin.unsafe(`CREATE FUNCTION ${functionName}() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.session_id = '${session.id}'::uuid AND NEW.item_ordered::text LIKE '%first answer%' THEN
          PERFORM pg_advisory_xact_lock(6791, ${lockKey});
          PERFORM pg_sleep(30);
        END IF; RETURN NEW; END $$;
        CREATE TRIGGER ${triggerName} BEFORE INSERT ON session_history_items
        FOR EACH ROW EXECUTE FUNCTION ${functionName}();`);
      worker = await restartTestWorker(nativeConnection, taskQueue, activities);
      run = worker.run();
      const handle = await sessionClient(connection, dbClient).workflow.start("sessionWorkflow", {
        taskQueue,
        workflowId: `session-${session.id}`,
        args: [
          { accountId: grant.accountId, workspaceId: grant.workspaceId, sessionId: session.id },
        ],
      });
      const shownBeforeHistory: string[] = [];
      let losses = 0;
      await waitFor(
        async () => {
          const blocked = await admin<Array<{ pid: number }>>`
          select activity.pid from pg_locks lock join pg_stat_activity activity on activity.pid = lock.pid
          where lock.locktype = 'advisory' and lock.classid = 6791 and lock.objid = ${lockKey}
            and lock.granted and activity.datname = current_database() and activity.wait_event = 'PgSleep'
        `;
          for (const { pid } of blocked) {
            // The reply's history row is not durable yet: the reply may not be.
            const shown = await listSessionEvents(
              dbClient.db,
              grant.workspaceId,
              session.id,
              0,
              500,
            );
            for (const event of shown) {
              if (
                event.type === "agent.message.completed" &&
                (event.payload as { text?: unknown }).text === "first answer"
              )
                shownBeforeHistory.push(event.id);
            }
            await admin`select pg_terminate_backend(${pid})`;
            losses += 1;
          }
          const turns = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
          return model.calls === 2 && turns[0]?.executionGeneration === 2;
        },
        { timeoutMs: 60_000, intervalMs: 10 },
      );
      expect(losses).toBeGreaterThan(0);
      await admin.unsafe(
        `DROP TRIGGER ${triggerName} ON session_history_items; DROP FUNCTION ${functionName}();`,
      );
      await handle.result();
      await waitFor(
        async () => {
          await activities.dispatchSessionWorkflowWakes();
          const turns = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
          return turns[0]?.status === "completed" || turns[0]?.status === "failed";
        },
        { timeoutMs: 30_000, intervalMs: 50 },
      );
      const turns = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({ id: accepted.turn.id, status: "completed" });
      const events = await listSessionEvents(dbClient.db, grant.workspaceId, session.id, 0, 500);
      // The first reply committed only with its history, so it was lost with
      // it: the person sees exactly one answer, the recovered attempt's.
      const replies = events.filter(
        (event) =>
          event.type === "agent.message.completed" &&
          (event.turnAssociation ?? "current") === "current" &&
          !event.duplicateOfEventId,
      );
      expect(replies.map((event) => (event.payload as { text?: unknown }).text)).toEqual([
        "second answer",
      ]);
      expect(shownBeforeHistory).toEqual([]);
      // Nothing of the lost response is shown, its provider-hosted calls included.
      expect(events.filter((event) => event.type === "agent.toolCall.created")).toEqual([]);
      const completed = events.filter((event) => event.type === "turn.completed");
      expect(completed).toHaveLength(1);
      expect(completed[0]?.payload).toMatchObject({ output: "second answer" });
      const history = await getSessionHistoryItems(dbClient.db, grant.workspaceId, session.id);
      const answers = history.filter(
        (row) => (row.item as { role?: unknown }).role === "assistant",
      );
      expect(answers.map((row) => JSON.stringify(row.item))).toEqual([
        expect.stringContaining("second answer"),
      ]);
      expect(
        history.filter((row) => (row.item as { type?: unknown }).type === "hosted_tool_call"),
      ).toEqual([]);
      expect((await getSession(dbClient.db, grant.workspaceId, session.id))?.status).toBe("idle");
    } finally {
      await admin.unsafe(
        `DROP TRIGGER IF EXISTS ${triggerName} ON session_history_items; DROP FUNCTION IF EXISTS ${functionName}();`,
      );
      worker?.shutdown();
      await run;
      await admin.end({ timeout: 1 });
      await signaler.close();
    }
  };

  test(
    "database loss while saving a reply's history never shows that reply without it",
    () =>
      expectUnsavedReplyNeverShown({
        id: "unsaved-reply",
        outputText: "first answer",
        chunks: ["first ", "answer"],
      }),
    180_000,
  );

  test(
    "database loss while saving a reply's history never shows it beside a provider-hosted call",
    () =>
      // A web search the provider ran settles in the response itself: the reply
      // beside it commits with its history exactly like a reply alone.
      expectUnsavedReplyNeverShown({
        id: "unsaved-hosted-reply",
        chunks: ["first ", "answer"],
        output: [
          {
            type: "hosted_tool_call",
            id: "ws_unsaved",
            name: "web_search_call",
            status: "completed",
            providerData: {
              type: "web_search_call",
              id: "ws_unsaved",
              action: { type: "search", query: "synthetic documentation" },
            },
          },
          assistantMessage("first answer"),
        ],
      }),
    180_000,
  );

  test("a draining worker completes a streamed turn naturally beyond the old five-second grace", async () => {
    const grant = await testGrant();
    const taskQueue = `natural-drain-${crypto.randomUUID()}`;
    const model = new ScriptedModel([
      {
        id: "natural",
        outputText: "finished normally",
        chunks: Array.from({ length: 16 }, () => "tick "),
        delayMs: 500,
      },
    ]);
    const settings = testSettings({
      databaseUrl: services.databaseUrl,
      natsUrl: services.natsUrl,
      temporalHost: services.temporalHost,
      temporalTaskQueue: taskQueue,
    });
    const activities = createActivityTestHarness({
      settings,
      db: dbClient.db,
      bus,
      runtime: createProductionAgentRuntime({ model }),
    });
    const session = await createSession(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "finish naturally",
      resources: [],
      tools: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await submitTestHumanPrompt(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
      text: "finish naturally",
      resources: [],
      tools: [],
      delivery: "send",
      reasoningEffortFallback: settings.openaiReasoningEffort,
    });
    const worker = await restartTestWorker(nativeConnection, taskQueue, activities, 90_000);
    const running = worker.run();
    const client = sessionClient(connection, dbClient);
    const handle = await client.workflow.start("sessionWorkflow", {
      taskQueue,
      workflowId: `session-${session.id}`,
      args: [{ accountId: grant.accountId, workspaceId: grant.workspaceId, sessionId: session.id }],
    });
    await waitFor(() => model.calls === 1);
    worker.shutdown();
    await running;
    const events = await listSessionEvents(dbClient.db, grant.workspaceId, session.id, 0, 500);
    expect(events.filter((event) => event.type === "turn.recovery.requested")).toHaveLength(0);
    expect(
      (await listSessionTurns(dbClient.db, grant.workspaceId, session.id)).map(
        (turn) => turn.status,
      ),
    ).toEqual(["completed"]);
    expect(model.calls).toBe(1);
    // A replacement control poller consumes the activity completion after the
    // original control poller has stopped; no second model call is necessary.
    const replacement = await restartTestWorker(nativeConnection, taskQueue, activities);
    const replacementRun = replacement.run();
    try {
      await handle.result();
    } finally {
      replacement.shutdown();
      await replacementRun;
    }
    expect(model.calls).toBe(1);
  }, 180_000);

  test("graceful worker shutdown before model progress recovers the same turn untouched", async () => {
    const grant = await testGrant();
    const taskQueue = `worker-restart-early-${crypto.randomUUID()}`;
    const model = new ScriptedModel([
      // The only model call: the first attempt is interrupted before it ever
      // reaches the model, so the rerun replays the original trigger cleanly.
      {
        id: "early-call-1",
        outputText: "did the work",
        chunks: ["did ", "the ", "work"],
      },
    ]);
    const settings = testSettings({
      databaseUrl: services.databaseUrl,
      natsUrl: services.natsUrl,
      temporalHost: services.temporalHost,
      temporalTaskQueue: taskQueue,
    });
    const activities = createActivityTestHarness({
      settings,
      db: dbClient.db,
      bus,
      runtime: createProductionAgentRuntime({ model }),
    });
    let turnDispatches = 0;
    const gatedActivities = {
      ...activities,
      // The first dispatch holds the agent-turn activity in its setup window
      // (before turn.started is published) until the worker's graceful
      // shutdown has delivered cancellation — deterministically landing the
      // shutdown before the turn visibly started. The same turn must become
      // recoverable, not fail or enter the prompt queue again.
      runAgentTurn: async (input: Parameters<typeof activities.runAgentTurn>[0]) => {
        turnDispatches += 1;
        if (turnDispatches === 1) {
          await new Promise<void>((resolve) => {
            const signal = currentActivityContext()?.cancellationSignal;
            if (!signal || signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
        return await activities.runAgentTurn(input);
      },
    };
    const session = await createSession(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "do the early work",
      resources: [],
      tools: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const workflowId = `session-${session.id}`;
    const accepted = await submitTestHumanPrompt(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
      text: "do the early work",
      resources: [],
      tools: [],
      delivery: "send",
      reasoningEffortFallback: settings.openaiReasoningEffort,
    });

    const firstWorker = await restartTestWorker(nativeConnection, taskQueue, gatedActivities);
    const firstRun = firstWorker.run();
    const client = sessionClient(connection, dbClient);
    const handle = await client.workflow.start("sessionWorkflow", {
      taskQueue,
      workflowId,
      args: [
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId: session.id,
        },
      ],
    });

    // Pull the plug while the turn activity is still in setup.
    try {
      await waitFor(() => turnDispatches === 1);
    } finally {
      firstWorker.shutdown();
      await firstRun;
    }

    // Between workers the turn is recoverable; nothing else happened, so the
    // next attempt reuses its original trigger and canonical prompt.
    const recovering = await getSession(dbClient.db, grant.workspaceId, session.id);
    expect(recovering?.status).toBe("recovering");
    const turnsAfterShutdown = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
    expect(turnsAfterShutdown.map((turn) => turn.status)).toEqual(["recovering"]);
    expect(turnsAfterShutdown[0]?.id).toBe(accepted.turn.id);
    expect(turnsAfterShutdown[0]?.triggerEventId).toBe(accepted.accepted.id);
    const eventsAfterShutdown = await listSessionEvents(
      dbClient.db,
      grant.workspaceId,
      session.id,
      0,
      200,
    );
    expect(eventsAfterShutdown.some((event) => event.type === "turn.recovery.requested")).toBe(
      true,
    );
    expect(eventsAfterShutdown.some((event) => event.type === "turn.started")).toBe(false);
    expect(eventsAfterShutdown.some((event) => event.type === "turn.failed")).toBe(false);
    expect(model.calls).toBe(0);

    const secondWorker = await restartTestWorker(nativeConnection, taskQueue, gatedActivities);
    const secondRun = secondWorker.run();
    try {
      await handle.result();
    } finally {
      secondWorker.shutdown();
      await secondRun;
    }

    const finished = await getSession(dbClient.db, grant.workspaceId, session.id);
    expect(finished?.status).toBe("idle");
    const turns = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
    expect(turns.map((turn) => turn.status)).toEqual(["completed"]);
    const events = await listSessionEvents(dbClient.db, grant.workspaceId, session.id, 0, 500);
    expect(events.filter((event) => event.type === "turn.recovery.requested")).toHaveLength(1);
    expect(events.filter((event) => event.type === "turn.started")).toHaveLength(1);
    expect(events.some((event) => event.type === "turn.failed")).toBe(false);
    expect(latestStatus(events)).toBe("idle");
    // The next attempt entered through the original trigger without a synthetic message.
    expect(model.calls).toBe(1);
    const rerunRequest = JSON.stringify(
      (model.requests.at(-1) as { input?: unknown })?.input ?? "",
    );
    expect(rerunRequest).toContain("do the early work");
    expect(
      events.some(
        (event) =>
          event.type === "agent.message.completed" &&
          JSON.stringify(event.payload).includes("did the work"),
      ),
    ).toBe(true);
  }, 180_000);

  test("a late activity settlement after Pause is stale and cannot override recovery truth", async () => {
    const grant = await testGrant();
    const taskQueue = `pause-zombie-race-${crypto.randomUUID()}`;
    const settings = testSettings({
      databaseUrl: services.databaseUrl,
      natsUrl: services.natsUrl,
      temporalHost: services.temporalHost,
      temporalTaskQueue: taskQueue,
    });
    const model = new ScriptedModel([
      {
        id: "pause-zombie-call",
        chunks: Array.from({ length: 10_000 }, () => "tick "),
        delayMs: 50,
        outputText: "must not finish",
      },
    ]);
    const baseActivities = createActivityTestHarness({
      settings,
      db: dbClient.db,
      bus,
      runtime: createProductionAgentRuntime({ model }),
    });
    let dispatchedAttemptId: string | null = null;
    let interruptSettled!: () => void;
    const interruptSettlement = new Promise<void>((resolve) => {
      interruptSettled = resolve;
    });
    let lateSettlement: Awaited<ReturnType<typeof applySessionTurnSettlement>> | null = null;
    const activities = {
      ...baseActivities,
      settleSessionInterruptions: async (
        input: Parameters<typeof baseActivities.settleSessionInterruptions>[0],
      ) => {
        const result = await baseActivities.settleSessionInterruptions(input);
        interruptSettled();
        return result;
      },
      runAgentTurn: async (input: Parameters<typeof baseActivities.runAgentTurn>[0]) => {
        dispatchedAttemptId = input.attemptId;
        let result: Awaited<ReturnType<typeof baseActivities.runAgentTurn>> | null = null;
        let activityError: unknown;
        try {
          result = await baseActivities.runAgentTurn(input);
          if (result.status === "unclaimed") return result;
        } catch (error) {
          activityError = error;
        }
        // Deterministically model the production zombie boundary: the real
        // activity has observed cancellation, then this wrapper publishes a
        // terminal settlement from that fenced attempt after Pause committed.
        await interruptSettlement;
        const [turn] = await listSessionTurns(dbClient.db, input.workspaceId, input.sessionId);
        if (!turn) throw new Error(`zombie fixture turn disappeared for ${input.sessionId}`);
        lateSettlement = await applySessionTurnSettlement(dbClient.db, input.workspaceId, {
          sessionId: input.sessionId,
          turnId: turn.id,
          triggerEventId: turn.triggerEventId,
          attemptId: input.attemptId,
          turnStatus: "completed",
          sessionStatus: "idle",
          activeTurnId: null,
          events: [
            {
              type: "turn.completed",
              payload: { output: "late zombie output" },
            },
          ],
        });
        if (activityError) throw activityError;
        return result!;
      },
    };
    const session = await createSession(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "hold until steer",
      resources: [],
      tools: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const workflowId = `session-${session.id}`;
    await submitTestHumanPrompt(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
      text: "hold until pause",
      resources: [],
      tools: [],
      delivery: "send",
      reasoningEffortFallback: "xhigh",
    });

    const worker = await restartTestWorker(nativeConnection, taskQueue, activities);
    const workerRun = worker.run();
    const client = sessionClient(connection, dbClient);
    const handle = await client.workflow.start("sessionWorkflow", {
      taskQueue,
      workflowId,
      args: [
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId: session.id,
        },
      ],
    });
    try {
      await waitFor(async () => {
        const [turn] = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
        return (
          dispatchedAttemptId !== null &&
          turn?.status === "running" &&
          turn.activeAttemptId === dispatchedAttemptId
        );
      });
      const pause = await withWorkspaceSessionActivityRls(dbClient.db, grant.workspaceId, (db) =>
        mutateSessionControlInTransaction(db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId: session.id,
          actor: { type: "human", subjectId: grant.subjectId },
          action: "pause",
          reason: "operator pause",
          operationKey: `pause-zombie-${crypto.randomUUID()}`,
        }),
      );
      expect(pause.interruptionCount).toBe(1);
      await handle.signal("sessionControl");
      await handle.result();
    } finally {
      worker.shutdown();
      await workerRun;
    }

    expect(lateSettlement).toMatchObject({
      action: "stale",
      turnStatus: "recovering",
      events: [],
    });
    const turns = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
    expect(turns.map((turn) => turn.status)).toEqual(["recovering"]);
    const events = await listSessionEvents(dbClient.db, grant.workspaceId, session.id, 0, 100);
    expect(events.filter((event) => event.type === "turn.recovery.requested")).toHaveLength(1);
    expect(events.filter((event) => event.type === "turn.completed")).toHaveLength(0);
    expect(events.filter((event) => event.type === "turn.failed")).toHaveLength(0);
    expect(
      events.filter(
        (event) =>
          event.clientEventId === `opengeni:paused-recovery-settled:${dispatchedAttemptId}`,
      ),
    ).toHaveLength(1);
    expect(await getSession(dbClient.db, grant.workspaceId, session.id)).toMatchObject({
      status: "idle",
      activeTurnId: turns[0]!.id,
      effectiveControl: { state: "paused" },
    });
  }, 180_000);

  test("a failed session accepts a new user message and revives from stored items", async () => {
    const grant = await testGrant();
    const taskQueue = `failed-revival-${crypto.randomUUID()}`;
    const model = new ScriptedModel([
      // Turn 1 completes normally so the session has stored conversation truth.
      {
        id: "revive-call-1",
        outputText: "first answer",
        chunks: ["first ", "answer"],
      },
      // Turn 2 blows up with a non-retryable agent error: the session fails.
      { id: "revive-call-2", error: new Error("agent exploded mid-turn") },
      // Turn 3 is the revival turn, running from stored items.
      {
        id: "revive-call-3",
        outputText: "revived and answered",
        chunks: ["revived ", "and ", "answered"],
      },
    ]);
    const settings = testSettings({
      databaseUrl: services.databaseUrl,
      natsUrl: services.natsUrl,
      temporalHost: services.temporalHost,
      temporalTaskQueue: taskQueue,
    });
    const activities = createActivityTestHarness({
      settings,
      db: dbClient.db,
      bus,
      runtime: createProductionAgentRuntime({ model }),
    });
    const session = await createSession(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "answer me",
      resources: [],
      tools: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const workflowId = `session-${session.id}`;
    await submitTestHumanPrompt(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
      text: "answer me",
      resources: [],
      tools: [],
      delivery: "send",
      reasoningEffortFallback: settings.openaiReasoningEffort,
    });
    const client = sessionClient(connection, dbClient);
    // Same signalWithStart wiring as the production API client: revival of a
    // failed session must start a fresh workflow run for the completed one.
    const workflowClient: SessionWorkflowClient = {
      signalUserMessage: async () => undefined,
      wakeSessionWorkflow: async (input) => {
        await client.workflow.signalWithStart("sessionWorkflow", {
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
          signal: "queueChanged",
        });
      },
      requestSessionWorkflowWakeDispatch: async () => undefined,
      signalApprovalDecision: async () => undefined,
      signalSessionControl: async () => undefined,
      syncScheduledTask: async () => undefined,
      deleteScheduledTaskSchedule: async () => undefined,
      triggerScheduledTask: async () => undefined,
    };
    const sendUserMessage = async (text: string) =>
      await postUserMessageTurn({
        db: dbClient.db,
        bus,
        workflowClient,
        settings,
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: session.id,
        text,
        resources: [],
        tools: [],
      });

    const worker = await restartTestWorker(nativeConnection, taskQueue, activities);
    const run = worker.run();
    try {
      await client.workflow.start("sessionWorkflow", {
        taskQueue,
        workflowId,
        args: [
          {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            sessionId: session.id,
          },
        ],
      });
      await waitFor(
        async () =>
          (await getSession(dbClient.db, grant.workspaceId, session.id))?.status === "idle",
      );

      // Turn 2 fails the session for real.
      await sendUserMessage("do the next thing");
      await waitFor(
        async () =>
          (await getSession(dbClient.db, grant.workspaceId, session.id))?.status === "failed",
      );
      const turnsAfterFailure = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
      expect(turnsAfterFailure.map((turn) => turn.status)).toEqual(["completed", "failed"]);

      // Revival: the failed session accepts the message (no 409), goes back
      // to queued, and a fresh workflow run executes the turn from stored
      // conversation truth. The new run deliberately reuses the stable workflow
      // ID and Temporal restarts its activity-ID sequence; only the first-class
      // workflow run ID keeps this dispatch distinct from the original run.
      await sendUserMessage("are you still there?");
      await waitFor(
        async () =>
          (await getSession(dbClient.db, grant.workspaceId, session.id))?.status === "idle",
      );
    } finally {
      worker.shutdown();
      await run;
    }

    const turns = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
    expect(turns.map((turn) => turn.status)).toEqual(["completed", "failed", "completed"]);
    expect(model.calls).toBe(3);
    // The revival turn was built from stored items: turn 1's conversation
    // truth is threaded in alongside the new user message.
    const revivalRequest = JSON.stringify(
      (model.requests.at(-1) as { input?: unknown })?.input ?? "",
    );
    expect(revivalRequest).toContain("first answer");
    expect(revivalRequest).toContain("are you still there?");
    const events = await listSessionEvents(dbClient.db, grant.workspaceId, session.id, 0, 500);
    const statuses = events
      .filter((event) => event.type === "session.status.changed")
      .map((event) => (event.payload as { status?: string }).status);
    expect(statuses.slice(statuses.lastIndexOf("failed"))).toEqual([
      "failed",
      "queued",
      "running",
      "idle",
    ]);
    expect(
      events.some(
        (event) =>
          event.type === "agent.message.completed" &&
          JSON.stringify(event.payload).includes("revived and answered"),
      ),
    ).toBe(true);
  }, 180_000);

  // Staging, 2026-12-19: with the database saturated, healthy workers lost
  // turns whose claim outlasted the heartbeat timeout, because nothing
  // heartbeated before the claim finished; one turn failed after four losses.
  test("a claim slower than the heartbeat timeout keeps its turn on a healthy worker", async () => {
    const grant = await testGrant();
    const taskQueue = `worker-restart-slow-claim-${crypto.randomUUID()}`;
    const model = new ScriptedModel([{ id: "slow-claim-1", outputText: "answered" }]);
    const settings = testSettings({
      databaseUrl: services.databaseUrl,
      natsUrl: services.natsUrl,
      temporalHost: services.temporalHost,
      temporalTaskQueue: taskQueue,
      // A host that owns funding admits each run; its first answer (the
      // claim's) takes longer than the two-second heartbeat timeout below.
      billingMode: "stripe",
      usageLimitsMode: "managed",
      modelPricingJson: JSON.stringify({
        "scripted-model": { inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1 },
      }),
    });
    let admissions = 0;
    const activities = createActivityTestHarness({
      settings,
      db: dbClient.db,
      bus,
      runtime: createProductionAgentRuntime({ model }),
      entitlements: {
        admitRun: async () => {
          admissions += 1;
          if (admissions === 1) await Bun.sleep(5_000);
          return { allowed: true };
        },
      } as never,
    });
    const session = await createSession(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "answer after a slow claim",
      resources: [],
      tools: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await submitTestHumanPrompt(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
      text: "answer after a slow claim",
      resources: [],
      tools: [],
      delivery: "send",
      reasoningEffortFallback: settings.openaiReasoningEffort,
    });
    const workflowId = `session-${session.id}`;
    if (backend === "postgres") {
      // The production session loop and turn runner, reporting a turn lost
      // after two seconds without a heartbeat.
      if (!orchestratorDatabase) throw new Error("the orchestrator test database is not ready");
      const worker = postgresTestWorker(orchestratorDatabase, taskQueue, activities as never, {
        heartbeatTimeoutMs: 2_000,
        renewRetryMs: 200,
      });
      const running = worker.run();
      try {
        const handle = await sessionClient(connection, dbClient).workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [
            { accountId: grant.accountId, workspaceId: grant.workspaceId, sessionId: session.id },
          ],
        });
        await handle.result();
      } finally {
        worker.shutdown();
        await running;
      }
      const admin = postgres(services.databaseUrl, { max: 1 });
      try {
        const dispatches = await admin<Array<{ state: string }>>`
          select state from orchestrator_turn_dispatches where session_id = ${session.id}::uuid`;
        expect(dispatches.map((row) => row.state)).toEqual(["completed"]);
      } finally {
        await admin.end();
      }
    } else {
      // The production turn activity on a real Temporal server, with a
      // two-second heartbeat timeout.
      const worker = await Worker.create({
        connection: nativeConnection,
        namespace: "default",
        taskQueue,
        workflowsPath: new URL(
          "../../apps/worker/test/fixtures/claim-liveness-workflow.ts",
          import.meta.url,
        ).pathname,
        activities: { runAgentTurn: activities.runAgentTurn },
      });
      const result = await worker.runUntil(
        new Client({ connection }).workflow.execute("claimLivenessWorkflow", {
          taskQueue,
          workflowId: `${workflowId}-claim-liveness`,
          args: [
            {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              sessionId: session.id,
              workflowId,
              workflowRunId: crypto.randomUUID(),
              attemptId: crypto.randomUUID(),
              trigger: { kind: "next" },
            },
          ],
        }),
      );
      expect(result).toMatchObject({ status: "idle" });
    }
    expect(admissions).toBeGreaterThanOrEqual(1);
    expect(model.calls).toBe(1);
    const turns = await listSessionTurns(dbClient.db, grant.workspaceId, session.id);
    expect(turns.map((turn) => turn.status)).toEqual(["completed"]);
    const events = await listSessionEvents(dbClient.db, grant.workspaceId, session.id, 0, 500);
    expect(events.some((event) => event.type === "turn.recovery.requested")).toBe(false);
    expect(events.some((event) => event.type === "turn.failed")).toBe(false);
  }, 120_000);

  async function testGrant(): Promise<AccessGrant> {
    const id = crypto.randomUUID();
    const context = await bootstrapWorkspace(dbClient.db, {
      accountExternalSource: "test:worker-restart",
      accountExternalId: `account:${id}`,
      accountName: "Worker restart account",
      workspaceExternalSource: "test:worker-restart",
      workspaceExternalId: `workspace:${id}`,
      workspaceName: "Worker restart workspace",
      subjectId: `test:worker-restart:${id}`,
      subjectLabel: "Worker restart integration",
    });
    const grant = context.workspaceGrants[0];
    if (!grant) {
      throw new Error("Worker restart test did not create a workspace grant");
    }
    return grant;
  }
});

function sessionClient(connection: Connection, dbClient: ReturnType<typeof createDb>): Client {
  if (backend === "postgres") return postgresSessionClient(dbClient.db) as unknown as Client;
  return new Client({ connection });
}

/** The worker's workflow signaler for the backend under test. */
async function testWorkflowSignaler(
  settings: ReturnType<typeof testSettings>,
  dbClient: ReturnType<typeof createDb>,
) {
  if (backend === "temporal") return await createWorkerWorkflowSignaler(settings, dbClient.db);
  const signals = createOrchestratorSessionSignals({
    db: dbClient.db,
    taskQueue: settings.temporalTaskQueue,
    engines: { primary: "postgres", temporal: false, postgres: true },
  });
  return { ...signals, close: async () => undefined };
}

async function restartTestWorker(
  nativeConnection: NativeConnection,
  taskQueue: string,
  activities: ReturnType<typeof createActivityTestHarness>,
  graceMs = 5_000,
): Promise<{ run: () => Promise<void>; shutdown: () => void }> {
  if (backend === "postgres") {
    if (!orchestratorDatabase) throw new Error("the orchestrator test database is not ready");
    // The same short natural-drain grace and checkpoint window as below.
    return postgresTestWorker(orchestratorDatabase, taskQueue, activities as never, {
      turnShutdownGraceMs: graceMs,
      turnShutdownForceMs: graceMs + 15_000,
    });
  }
  const { runAgentTurn, ...controlActivities } = activities;
  const [control, turns] = await Promise.all([
    Worker.create({
      connection: nativeConnection,
      namespace: "default",
      taskQueue,
      workflowsPath: new URL("../../apps/worker/src/workflows.ts", import.meta.url).pathname,
      activities: controlActivities,
      maxConcurrentActivityTaskExecutions: CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES,
    }),
    Worker.create({
      connection: nativeConnection,
      namespace: "default",
      taskQueue: turnTaskQueue(taskQueue),
      activities: { runAgentTurn },
      // A short configured natural-drain grace, as with
      // OPENGENI_TURN_WORKER_SHUTDOWN_GRACE_MS=5000: these restart tests must
      // reach the WORKER_SHUTDOWN checkpoint and recovery path, which the
      // 90-second production default reserves for turns outlasting the drain.
      ...temporalWorkerShutdownOptions(
        resolveWorkerShutdownTiming("turn", {
          turnWorkerShutdownGraceMs: graceMs,
          turnWorkerShutdownForceMs: graceMs + 15_000,
        }),
      ),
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
