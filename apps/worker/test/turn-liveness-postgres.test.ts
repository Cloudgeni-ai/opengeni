// A heartbeat timeout tells the engine a turn worker is gone. Staging,
// 2026-12-19: with the database saturated, healthy workers lost turns whose
// claim outlasted the two-minute heartbeat timeout (no heartbeat was sent
// before the claim finished), one turn failed after four such losses, and one
// turn's quiescence receipt waiting on the database drained 22 healthy turns.
// Real worker turn path and real PostgreSQL in the production RLS posture;
// the Postgres engine's own turn runner; offline model.

import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import type { Model, ModelResponse, StreamEvent } from "@openai/agents";
import { asyncLocalStorage, CancelledFailure, Context } from "@temporalio/activity";
import {
  ORCHESTRATOR_TURN_ACTIVITY,
  TURN_ACTIVITY_CANCELLATION_HEARTBEAT_INTERVAL_MS,
} from "@opengeni/core";
import * as opengeniDb from "@opengeni/db";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  initializeSessionStartAtomically,
} from "@opengeni/db";
import {
  fixedTurnAdmission,
  PostgresTurnRunner,
  signalOrchestratorSession,
} from "@opengeni/orchestrator";
import {
  claimDueOrchestratorSessions,
  insertOrchestratorTurnDispatch,
  readOrchestratorTurnDispatch,
} from "@opengeni/orchestrator/testing";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { ScriptedModel, assistantMessage } from "@opengeni/testing/scripted-model";
import { createProductionAgentRuntime, type OpenGeniRuntime } from "@opengeni/runtime";
import { RunningTurnChecks } from "../src/activities/running-turn-checks";
import { createActivityTestHarness } from "../src/activities";
import { createRunAgentTurnActivity, TURN_CLAIM_STALL_MS } from "../src/activities/agent-turn/run";

setDefaultTimeout(120_000);
let shared: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("turn-liveness", "og_liveness");
  if (!acquired) throw new Error("Native PostgreSQL required for turn liveness tests");
  shared = acquired;
  app = createDb(shared.appUrl, { searchPath: shared.schema });
}, 600_000);
afterAll(async () => {
  await app?.close();
  await shared?.release();
}, 60_000);

async function startSession(model: string) {
  const subjectId = `user:turn-liveness:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "turn-liveness",
    accountExternalId: crypto.randomUUID(),
    accountName: "Turn liveness",
    workspaceExternalSource: "turn-liveness",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Turn liveness",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const ctx = { accountId: grant.accountId, workspaceId: grant.workspaceId!, subjectId };
  const session = await createSession(app.db, {
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    createdBy: { kind: "subject", subjectId },
    initialMessage: "Answer",
    resources: [],
    tools: [],
    metadata: {},
    model,
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(app.db, {
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
    goal: null,
  });
  return { ...ctx, sessionId: session.id };
}

function offlineRuntime(model: Model, runStream?: OpenGeniRuntime["runStream"]): OpenGeniRuntime {
  const production = createProductionAgentRuntime({ model });
  return {
    ...production,
    configure: () => {},
    ...(runStream ? { runStream } : {}),
    resolveTurnModel: () => ({
      provider: { id: "test-chat", label: "Offline", kind: "api-key", api: "chat", builtin: false },
      client: {} as NonNullable<ReturnType<OpenGeniRuntime["resolveTurnModel"]>>["client"],
      model,
      configured: {
        id: "offline-model",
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
  };
}

/** An answering model whose host admits the run only after `admissionMs`, as a
 * claim whose admission reads wait on a saturated database. */
function slowClaimHarness(
  admissionMs: number,
  onAdmissionWait?: () => void,
  admission: "allowed" | "throws" = "allowed",
  turnClaimStallMs?: number,
) {
  const scripted = new ScriptedModel([{ inputTokens: 10, output: [assistantMessage("done")] }]);
  const activities = createActivityTestHarness({
    settings: testSettings({
      databaseUrl: shared.appUrl,
      openaiModel: "offline-model",
      sandboxBackend: "none",
      // A host that owns funding admits each run (entitlements.admitRun).
      billingMode: "stripe",
      usageLimitsMode: "managed",
      modelPricingJson: JSON.stringify({
        "offline-model": { inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1 },
        "scripted-model": { inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1 },
      }),
    }),
    db: app.db,
    bus: new MemoryEventBus(),
    runtime: offlineRuntime(scripted),
    ...(turnClaimStallMs === undefined ? {} : { turnClaimStallMs }),
    entitlements: {
      admitRun: async () => {
        onAdmissionWait?.();
        await Bun.sleep(admissionMs);
        if (admission === "throws") throw new Error("canceling statement due to statement timeout");
        return { allowed: true };
      },
    } as never,
  });
  return { activities, scripted };
}

/** The Temporal activity context a turn worker gives runAgentTurn. */
function activityContext(
  signal: AbortSignal,
  heartbeat: (details: unknown) => void,
  heartbeatTimeoutMs = 120_000,
): Context {
  const cancelled = new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  cancelled.catch(() => undefined);
  const info = {
    activityId: "1",
    activityType: "runAgentTurn",
    attempt: 1,
    heartbeatTimeoutMs,
    isLocal: false,
    taskQueue: "turns",
  } as unknown as Context["info"];
  const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, log() {} };
  return new Context(
    info,
    cancelled,
    signal,
    heartbeat,
    undefined,
    log as unknown as Context["log"],
    undefined as unknown as Context["metricMeter"],
    {} as never,
  );
}

function turnInput(ctx: Awaited<ReturnType<typeof startSession>>, attemptId: string) {
  return {
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    sessionId: ctx.sessionId,
    workflowId: `session-${ctx.sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" as const },
  };
}

test("a turn heartbeats while its claim waits, before the claim finishes", async () => {
  const ctx = await startSession("offline-model");
  const heartbeats: number[] = [];
  let admissionStartedAt = 0;
  // The claim's admission is the first; later ones run between model calls.
  const { activities, scripted } = slowClaimHarness(1_600, () => {
    admissionStartedAt ||= performance.now();
  });
  const result = await asyncLocalStorage.run(
    activityContext(new AbortController().signal, () => heartbeats.push(performance.now())),
    () => activities.runAgentTurn(turnInput(ctx, crypto.randomUUID())),
  );
  expect(result.status).toBe("idle");
  expect(scripted.calls).toBe(1);
  expect(admissionStartedAt).toBeGreaterThan(0);
  const duringAdmission = heartbeats.filter(
    (at) => at > admissionStartedAt && at < admissionStartedAt + 1_600,
  );
  expect(duringAdmission.length).toBeGreaterThanOrEqual(2);
});

test("a running turn's heartbeat and Steer watch both use the worker's shared check", async () => {
  const ctx = await startSession("offline-model");
  const attemptId = crypto.randomUUID();
  const realWatch = RunningTurnChecks.prototype.watch;
  const watched = { ended: 0, mayHaveSteer: 0, closed: 0 };
  const watch = spyOn(RunningTurnChecks.prototype, "watch").mockImplementation(function (
    this: RunningTurnChecks,
    turn,
    listener,
  ) {
    expect(turn).toMatchObject({
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      attemptId,
    });
    if (listener.onEnded) watched.ended += 1;
    if (listener.onMayHaveSteer) watched.mayHaveSteer += 1;
    const check = realWatch.call(this, turn, listener);
    return {
      ...check,
      close: () => {
        watched.closed += 1;
        check.close();
      },
    };
  });
  try {
    const { activities } = slowClaimHarness(0);
    const result = await asyncLocalStorage.run(
      activityContext(new AbortController().signal, () => {}),
      () => activities.runAgentTurn(turnInput(ctx, attemptId)),
    );
    expect(result.status).toBe("idle");
    expect(watched).toEqual({ ended: 1, mayHaveSteer: 1, closed: 2 });
  } finally {
    watch.mockRestore();
  }
});

test("a turn heartbeats while a new worker's services start", async () => {
  const heartbeats: number[] = [];
  const runAgentTurn = createRunAgentTurnActivity(async () => {
    await Bun.sleep(1_600);
    throw new Error("services unavailable");
  });
  const ids = {
    accountId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
  } as Awaited<ReturnType<typeof startSession>>;
  const error = await asyncLocalStorage.run(
    activityContext(new AbortController().signal, () => heartbeats.push(performance.now())),
    () => runAgentTurn(turnInput(ids, crypto.randomUUID())).catch((caught: unknown) => caught),
  );
  expect(String(error)).toContain("services unavailable");
  expect(heartbeats.length).toBeGreaterThanOrEqual(2);
  const sent = heartbeats.length;
  await Bun.sleep(700);
  expect(heartbeats.length).toBe(sent);
});

test("services that never start stop heartbeating at the claim deadline", async () => {
  // Reach the ten-minute deadline at once: capture its timer and fire it.
  const realSetTimeout = globalThis.setTimeout;
  let reachDeadline: (() => void) | undefined;
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: () => void,
    ms?: number,
  ) => {
    if (ms === TURN_CLAIM_STALL_MS) {
      reachDeadline = callback;
      return realSetTimeout(() => undefined, 0);
    }
    return realSetTimeout(callback, ms);
  }) as unknown as typeof setTimeout);
  try {
    const heartbeats: number[] = [];
    const services = Promise.withResolvers<never>();
    const runAgentTurn = createRunAgentTurnActivity(() => services.promise);
    const ids = {
      accountId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
    } as Awaited<ReturnType<typeof startSession>>;
    const running = asyncLocalStorage.run(
      activityContext(new AbortController().signal, () => heartbeats.push(performance.now())),
      () => runAgentTurn(turnInput(ids, crypto.randomUUID())).catch((caught: unknown) => caught),
    );
    await Bun.sleep(1_100);
    expect(heartbeats.length).toBeGreaterThanOrEqual(2);
    expect(reachDeadline).toBeDefined();
    reachDeadline!();
    const sent = heartbeats.length;
    await Bun.sleep(700);
    expect(heartbeats.length).toBe(sent);
    services.reject(new Error("services unavailable"));
    expect(String(await running)).toContain("services unavailable");
  } finally {
    timers.mockRestore();
  }
});

test("a claim past its deadline stops heartbeating, and heartbeats again if it returns", async () => {
  const ctx = await startSession("offline-model");
  const heartbeats: Array<{ at: number; phase: unknown; stage: unknown }> = [];
  let admissionStartedAt = 0;
  // Every admission waits: the claim's first, then the one before the model.
  const { activities, scripted } = slowClaimHarness(
    2_400,
    () => {
      admissionStartedAt ||= performance.now();
    },
    "allowed",
    800,
  );
  const result = await asyncLocalStorage.run(
    activityContext(new AbortController().signal, (sent) => {
      const details = sent as Record<string, unknown>;
      heartbeats.push({
        at: performance.now(),
        phase: details.phase,
        stage: details.finalizationStage,
      });
    }),
    () => activities.runAgentTurn(turnInput(ctx, crypto.randomUUID())),
  );
  expect(result.status).toBe("idle");
  expect(scripted.calls).toBe(1);
  const admittedAt = admissionStartedAt + 2_400;
  expect(heartbeats.filter(({ at }) => at < admissionStartedAt + 800).length).toBeGreaterThan(0);
  // Past the deadline the stuck claim is silent, so the engine recovers it.
  expect(heartbeats.filter(({ at }) => at > admissionStartedAt + 1_300 && at < admittedAt)).toEqual(
    [],
  );
  // The claim returned after all: the turn's own heartbeat runs again.
  expect(
    heartbeats.some(
      ({ at, phase, stage }) => at > admittedAt && phase === "running" && stage === undefined,
    ),
  ).toBe(true);
});

test("a claim past its deadline that then fails heartbeats again while it settles", async () => {
  const ctx = await startSession("offline-model");
  // Each heartbeat owner is one interval at the cancellation heartbeat rate.
  const realSetInterval = globalThis.setInterval;
  const heartbeatTimersStartedAt: number[] = [];
  const intervals = spyOn(globalThis, "setInterval").mockImplementation(((
    callback: () => void,
    ms?: number,
  ) => {
    if (ms === TURN_ACTIVITY_CANCELLATION_HEARTBEAT_INTERVAL_MS) {
      heartbeatTimersStartedAt.push(performance.now());
    }
    return realSetInterval(callback, ms);
  }) as unknown as typeof setInterval);
  try {
    let admissionStartedAt = 0;
    const { activities, scripted } = slowClaimHarness(
      2_400,
      () => {
        admissionStartedAt ||= performance.now();
      },
      "throws",
      800,
    );
    await asyncLocalStorage.run(
      activityContext(new AbortController().signal, () => undefined),
      () => activities.runAgentTurn(turnInput(ctx, crypto.randomUUID())).catch(() => undefined),
    );
    expect(scripted.calls).toBe(0);
    // After the stalled claim throws, the turn's one heartbeat starts again for
    // failure settlement and carries on through cleanup.
    const failedAt = admissionStartedAt + 2_400;
    expect(heartbeatTimersStartedAt.filter((at) => at >= failedAt - 50).length).toBe(1);
  } finally {
    intervals.mockRestore();
  }
});

test("a claim that fails after choosing its turn still names the turn while it cleans up", async () => {
  const ctx = await startSession("offline-model");
  const details: Array<Record<string, unknown>> = [];
  const { activities, scripted } = slowClaimHarness(0, undefined, "throws");
  await asyncLocalStorage.run(
    activityContext(new AbortController().signal, (sent) =>
      details.push({ ...(sent as Record<string, unknown>) }),
    ),
    () => activities.runAgentTurn(turnInput(ctx, crypto.randomUUID())).catch(() => undefined),
  );
  expect(scripted.calls).toBe(0);
  const cleanup = details.filter((sent) => sent.finalizationStage !== undefined);
  expect(cleanup.length).toBeGreaterThan(0);
  for (const sent of cleanup) expect(sent.turnId).toEqual(expect.any(String));
});

test("Postgres engine: a claim slower than the heartbeat timeout keeps its turn", async () => {
  const ctx = await startSession("offline-model");
  const taskQueue = `liveness-${crypto.randomUUID()}`;
  const workflowId = `session-${ctx.sessionId}`;
  await signalOrchestratorSession(app.db, {
    sessionId: ctx.sessionId,
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    workflowId,
    taskQueue,
    kind: "queueChanged",
    start: true,
  });
  const coordinator = `liveness-coordinator-${ctx.sessionId}`;
  const [claimed] = await claimDueOrchestratorSessions(app.db, {
    taskQueue,
    owner: coordinator,
    leaseMs: 60_000,
    limit: 1,
  });
  expect(claimed?.sessionId).toBe(ctx.sessionId);
  const dispatchId = crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  const turn = { ...turnInput(ctx, attemptId), workflowRunId: claimed!.runId! };
  expect(
    await insertOrchestratorTurnDispatch(app.db, {
      id: dispatchId,
      attemptId,
      sessionId: ctx.sessionId,
      workflowRunId: claimed!.runId!,
      epoch: claimed!.epoch,
      owner: coordinator,
      leaseMs: 60_000,
      taskQueue: `${taskQueue}-turns`,
      input: { attemptId, turn },
    }),
  ).toBe(true);

  // The claim takes 2.5 s; the engine reports a turn lost after 1 s without
  // a heartbeat.
  const { activities, scripted } = slowClaimHarness(2_500);
  const losses: number[] = [];
  const runner = new PostgresTurnRunner({
    turn: ORCHESTRATOR_TURN_ACTIVITY,
    db: app.db,
    taskQueue: `${taskQueue}-turns`,
    activities: { runAgentTurn: activities.runAgentTurn },
    admission: fixedTurnAdmission(1),
    owner: `liveness-turn-${ctx.sessionId}`,
    leaseMs: 60_000,
    renewEveryMs: 200,
    renewRetryMs: 100,
    pollMs: 100,
    heartbeatTimeoutMs: 1_000,
    observability: {
      incrementCounter({ labels, amount }) {
        if (labels?.event === "lost_dispatch" && amount !== 0) losses.push(amount ?? 1);
      },
    } as never,
  });
  runner.start();
  try {
    const deadline = Date.now() + 30_000;
    let row = await readOrchestratorTurnDispatch(app.db, dispatchId);
    while (row && (row.state === "queued" || row.state === "running") && Date.now() < deadline) {
      await Bun.sleep(100);
      row = await readOrchestratorTurnDispatch(app.db, dispatchId);
    }
    expect(row?.state).toBe("completed");
    expect(losses).toEqual([]);
    expect(scripted.calls).toBe(1);
  } finally {
    await runner.shutdown();
  }
});

/** Counts who still listens to live events. */
class CountingBus extends MemoryEventBus {
  listeners = 0;
  override async subscribe(...args: Parameters<MemoryEventBus["subscribe"]>) {
    const unsubscribe = await super.subscribe(...args);
    this.listeners += 1;
    return () => {
      this.listeners -= 1;
      unsubscribe();
    };
  }
}

/** A real turn whose model request waits for `answer`, past the fast rate live events start with. */
async function runningTurn() {
  const ctx = await startSession("stuck-model");
  const bus = new CountingBus();
  const entered = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<never>();
  answer.promise.catch(() => undefined);
  const activities = createActivityTestHarness({
    settings: testSettings({
      databaseUrl: shared.appUrl,
      openaiModel: "stuck-model",
      sandboxBackend: "none",
    }),
    db: app.db,
    bus,
    runtime: offlineRuntime(new ScriptedModel([]), async () => {
      entered.resolve();
      return await answer.promise;
    }),
  });
  const beats: Array<{ at: number; finalizationStage?: unknown }> = [];
  const attemptId = crypto.randomUUID();
  const running = asyncLocalStorage
    .run(
      activityContext(new AbortController().signal, (details) => {
        beats.push({ ...(details as Record<string, unknown>), at: performance.now() });
      }),
      () => activities.runAgentTurn(turnInput(ctx, attemptId)),
    )
    .catch((error: unknown) => error);
  await entered.promise;
  await Bun.sleep(5_500);
  return {
    ctx,
    bus,
    beats,
    attemptId,
    running,
    fail: () => answer.reject(new Error("the model stream failed")),
    /** Beats sent while this much time passes. */
    async during(ms: number) {
      const from = beats.length;
      await Bun.sleep(ms);
      return beats.length - from;
    },
    /** Beats sent by the announcement itself. */
    async announce(turnAttemptId: string) {
      const from = beats.length;
      await bus.publish(ctx.workspaceId, ctx.sessionId, [
        { type: "turn.recovery.requested", turnAttemptId } as never,
      ]);
      return beats.length - from;
    },
  };
}

test("a running turn beats slowly, and at once when its interruption is announced", async () => {
  const turn = await runningTurn();
  expect(turn.bus.listeners).toBeGreaterThan(0);
  expect(await turn.during(3_000)).toBeLessThanOrEqual(2);
  expect(await turn.announce(crypto.randomUUID())).toBe(0);
  expect(await turn.announce(turn.attemptId)).toBe(1);
  expect(await turn.during(1_800)).toBeGreaterThanOrEqual(3);

  // The turn ends: nobody listens, and an announcement beats no more.
  turn.fail();
  await turn.running;
  expect(turn.bus.listeners).toBe(0);
  expect(await turn.announce(turn.attemptId)).toBe(0);
  expect(await turn.during(700)).toBe(0);
});

test("a write refused after a lost announcement beats at once", async () => {
  const turn = await runningTurn();
  const [row] = await shared.admin<Array<{ id: string; trigger: string }>>`
    select turn.id::text, turn.trigger_event_id::text as trigger
      from session_turn_attempts attempt join session_turns turn on turn.id = attempt.turn_id
     where attempt.id = ${turn.attemptId}::uuid`;
  // Right after a slow beat, so the next one is almost three seconds away.
  const last = turn.beats.length;
  while (turn.beats.length === last) await Bun.sleep(20);
  expect(
    await opengeniDb.requestSessionTurnRecovery(app.db, turn.ctx.workspaceId, {
      sessionId: turn.ctx.sessionId,
      turnId: row!.id,
      attemptId: turn.attemptId,
      triggerEventId: row!.trigger,
      reason: "worker_shutdown",
    }),
  ).toMatchObject({ action: "recovering" });
  const slowBeat = turn.beats.at(-1)!;
  const refusedFrom = turn.beats.length;
  turn.fail();
  await turn.running;
  const beat = turn.beats[refusedFrom];
  expect(beat).toBeDefined();
  expect(beat!.finalizationStage).toBeUndefined();
  expect(beat!.at - slowBeat.at).toBeLessThan(2_000);
});

test("a quiescence receipt stuck on the database releases only its attempt", async () => {
  const ctx = await startSession("stuck-model");
  const entered = Promise.withResolvers<void>();
  const never = new Promise<never>(() => undefined);
  const model: Model = {
    getResponse: async (): Promise<ModelResponse> => await never,
    getStreamedResponse: (): AsyncIterable<StreamEvent> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => await never }),
    }),
  };
  const runtime = offlineRuntime(model, async () => {
    entered.resolve();
    return await never;
  });
  const timeoutMs = 1_500;
  let drains = 0;
  const activities = createActivityTestHarness({
    settings: testSettings({
      databaseUrl: shared.appUrl,
      openaiModel: "stuck-model",
      sandboxBackend: "none",
    }),
    db: app.db,
    bus: new MemoryEventBus(),
    runtime,
    turnFinalizationTimeoutMs: timeoutMs,
    requestWorkerDrain: () => {
      drains += 1;
    },
  });
  // The receipt's transaction waits on the database until released.
  const gate = Promise.withResolvers<void>();
  const commit = opengeniDb.commitSessionAttemptQuiescence;
  const stalled = spyOn(opengeniDb, "commitSessionAttemptQuiescence").mockImplementation(
    async (...args) => {
      await gate.promise;
      return await commit(...args);
    },
  );
  const heartbeats: Array<{ at: number; stage: unknown }> = [];
  let receiptAt = 0;
  const attemptId = crypto.randomUUID();
  const shutdown = new AbortController();
  try {
    const running = asyncLocalStorage.run(
      activityContext(
        shutdown.signal,
        (details) => {
          const stage = (details as { finalizationStage?: unknown } | undefined)?.finalizationStage;
          if (stage === "quiescence_receipt" && receiptAt === 0) receiptAt = performance.now();
          heartbeats.push({ at: performance.now(), stage });
        },
        timeoutMs,
      ),
      () => activities.runAgentTurn(turnInput(ctx, attemptId)),
    );
    running.catch(() => undefined);
    await entered.promise;
    // A worker shutdown hands the turn off: physical cleanup completes, then
    // its receipt waits on the database.
    shutdown.abort(new CancelledFailure("WORKER_SHUTDOWN"));
    const receiptEntered = () => receiptAt > 0;
    const deadline = Date.now() + 20_000;
    while (!receiptEntered() && Date.now() < deadline) await Bun.sleep(20);
    expect(receiptAt).toBeGreaterThan(0);

    // Past the stage deadline: no worker drain, and no further heartbeat, so
    // the engine hands this one attempt to recovery.
    await Bun.sleep(receiptAt + timeoutMs + 200 - performance.now());
    expect(drains).toBe(0);
    const releasedAt = receiptAt + timeoutMs;
    await Bun.sleep(releasedAt + timeoutMs - 200 - performance.now());
    // Until then it did: the slow rate of this short timeout is every 500 ms.
    expect(
      heartbeats.filter(({ at }) => at > receiptAt && at < releasedAt).length,
    ).toBeGreaterThanOrEqual(2);
    expect(heartbeats.filter(({ at }) => at > releasedAt + 50)).toEqual([]);
    expect(drains).toBe(0);

    // Still stuck a deadline later: the worker is contained, as before.
    await Bun.sleep(releasedAt + timeoutMs + 300 - performance.now());
    expect(drains).toBe(1);

    // The database answers: the late receipt is the exact attempt's own.
    gate.resolve();
    expect(await running).toMatchObject({ status: "recovering", attemptId });
    const [closed] = await shared.admin<Array<{ outcome: string | null; quiesced: boolean }>>`
      select outcome, quiesced_at is not null as quiesced
        from session_turn_attempts where id = ${attemptId}::uuid`;
    expect(closed).toEqual({ outcome: "interrupted_recoverable", quiesced: true });
  } finally {
    gate.resolve();
    stalled.mockRestore();
  }
});
