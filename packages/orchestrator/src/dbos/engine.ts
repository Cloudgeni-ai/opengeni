import { DBOS, DBOSClient } from "@dbos-inc/dbos-sdk";
import { ActivityFailure } from "@temporalio/workflow";
import type { Database } from "@opengeni/db";
import {
  createOrchestratorActivityExecution,
  runInOrchestratorActivityContext,
  type OrchestratorActivityExecution,
} from "../activity-context";
import {
  decodeCause,
  decodeTurnActivityFailure,
  encodeActivityFailure,
  lostTurnActivityFailure,
  type EncodedFailure,
} from "../failure-codec";
import {
  CONTROL_ACTIVITY_OPTIONS,
  GOAL_ACTIVITY_OPTIONS,
  PEEK_ACTIVITY_OPTIONS,
  runControlActivity,
  type ControlActivityOptions,
} from "../sessions/activity-runner";
import type {
  SessionLoopHost,
  SessionWorkflow,
  TurnDispatchStart,
  TurnOutcome,
  WaitOptions,
} from "../sessions/host";
import {
  readOrchestratorSession,
  removeOrchestratorQuiescenceProof,
  type OrchestratorSessionRow,
} from "../sql/sessions";
import {
  claimDeadDbosExecutors,
  closeDbosSession,
  dbosLoopWorkflowId,
  dbosOrphanedSessions,
  ensureDbosExecutorTable,
  failDbosSession,
  heartbeatDbosExecutor,
  removeDbosExecutor,
} from "./sql";

/**
 * Spike: the session loop, wakes, timers, turn dispatch/execution and cancel
 * on DBOS Transact 5.7.0 (open source, no Conductor, no enterprise suspend
 * mode), running the unchanged `runSessionLoop` (docs/dbos-session-spike.md).
 *
 * - A loop run is a DBOS workflow `<workflowId>:g<generation>` on the queue
 *   `pgo-s-<taskQueue>`. One loop per session: one workflow ID per
 *   generation, and the generation only moves on a close compare-and-set.
 *   DBOS's own fence (owner_xid on every step record, child start and send)
 *   stops a stale execution at its next durable action.
 * - Every control activity is a DBOS step (one `operation_outputs` row).
 * - Waits are `DBOS.recv("wake")` with a durable deadline; the workflow stays
 *   resident in memory while it waits (parking in the database is
 *   enterprise-only). Signals bump the row's counters and `DBOS.send` a wake.
 * - A turn is a child workflow `turn:<attemptId>` on `pgo-t-<taskQueue>`
 *   (worker concurrency = turn slots); its one long step runs the turn
 *   activity. It sends `settled` with the outcome to the parent loop.
 * - Cancel is `DBOS.cancelWorkflow(turn)`; the step sees `cancelSignal`
 *   (DBOS polls workflow_status about once a second) and aborts the turn.
 * - Recovery: DBOS tracks no executor liveness, so processes heartbeat a
 *   registry row and a control process recovers silent executors with
 *   `DBOS.recoverWorkflows`. A recovered turn either reports the
 *   heartbeat-timeout failure (`turnRecovery: "lost"`, our invariant: a turn
 *   is never re-run by the engine; `recoverDispatch` starts a new attempt) or
 *   re-runs its step as DBOS does (`"rerun"`).
 */

export type DbosEngineRole = "control" | "turn";

type ActivityRecord = Record<string, (...args: never[]) => Promise<unknown>>;

export type DbosTaskQueueRegistration = {
  taskQueue: string;
  workflow?: SessionWorkflow;
  activities?: ActivityRecord;
  /** The turn activity (`runAgentTurn`). */
  turn?: (input: unknown) => Promise<unknown>;
  turnActivityType?: string;
  maxConcurrentLoops?: number;
  turnSlots?: number;
  onRunFailed?: (run: { workflowId: string; sessionId: string; error: unknown }) => void;
  capacityWakeJitterMaxMs?: number;
  random?: () => number;
};

export type DbosEngineOptions = {
  /** Runtime-role URL; DBOS keeps its tables in `schema` of this database. */
  appUrl: string;
  /** Owner URL used once to create the DBOS schema (DBOS.migrate). */
  adminUrl?: string;
  db: Database;
  executorId: string;
  roles: DbosEngineRole[];
  schema?: string;
  poolSize?: number;
  /** DBOS queue polling floor (DBOS default 1000 ms). */
  queuePollMs?: number;
  /** DBOS.recv's database poll while it waits (DBOS default 10 000 ms). */
  recvPollMs?: number;
  /** Queues this process dispatches (DBOS `listenQueues`); all when unset. */
  listenQueues?: string[];
  heartbeatEveryMs?: number;
  /** An executor silent this long is recovered elsewhere. */
  executorTimeoutMs?: number;
  orphanSweepMs?: number;
  turnRecovery?: "lost" | "rerun";
  /** A turn worker stops its turns once it could not heartbeat for an executor timeout. */
  selfFence?: boolean;
  /**
   * A turn that has not heartbeated for this long is reported lost (Temporal's
   * heartbeat timeout; DBOS steps have none). Default 120 000 ms.
   */
  heartbeatTimeoutMs?: number;
  logLevel?: string;
  warn?: (message: string, fields?: Record<string, unknown>) => void;
  /** Test/bench hook: time when a turn step starts and ends. */
  onTurnEvent?: (event: {
    kind: "start" | "end" | "cancelled";
    dispatchId: string;
    atMs: number;
  }) => void;
};

export const DBOS_SESSION_WORKFLOW = "opengeniSessionLoop";
export const DBOS_TURN_WORKFLOW = "opengeniTurn";
const WAKE_TOPIC = "wake";
const SCHEMA_DEFAULT = "dbos";
const FOREVER_SECONDS = 7 * 24 * 60 * 60;

export function dbosSessionQueue(taskQueue: string): string {
  return `pgo-s-${taskQueue}`;
}
export function dbosTurnQueue(taskQueue: string): string {
  return `pgo-t-${taskQueue}`;
}

/** Create the DBOS system schema (owner URL), granting the runtime role. */
export async function migrateDbosSchema(adminUrl: string, schema = SCHEMA_DEFAULT): Promise<void> {
  await DBOS.migrate(adminUrl, { schemaName: schema, applicationRole: "opengeni_app" });
}

/** Re-enqueue the PENDING workflows of executors declared dead (DBOS.recoverWorkflows). */
export async function recoverDbosExecutors(executorIds: string[]): Promise<number> {
  return (await DBOS.recoverWorkflows(executorIds)).length;
}

type LoopInput = {
  sessionId: string;
  accountId: string;
  workspaceId: string;
  workflowId: string;
  taskQueue: string;
  generation: number;
};

type TurnInput = {
  start: TurnDispatchStart;
  parentId: string;
  taskQueue: string;
  sessionId: string;
  workflowId: string;
  runId: string;
};

type EncodedOutcome =
  | { kind: "result"; result: unknown }
  | { kind: "failure"; failure: EncodedFailure };

type WakeMessage =
  | { kind: "signal"; atMs: number }
  | { kind: "settled"; dispatchId: string; outcome: EncodedOutcome; atMs: number };

type EncodedControlError =
  | {
      kind: "activity";
      activityType: string;
      activityId: string;
      retryState: ActivityFailure["retryState"];
      cause: EncodedFailure;
    }
  | { kind: "other"; failure: EncodedFailure };

function encodeControlError(error: unknown): EncodedControlError {
  if (error instanceof ActivityFailure) {
    return {
      kind: "activity",
      activityType: error.activityType,
      activityId: error.activityId ?? "",
      retryState: error.retryState,
      cause: encodeActivityFailure(error.cause, { cancelRequested: false }),
    };
  }
  return { kind: "other", failure: encodeActivityFailure(error, { cancelRequested: false }) };
}

function decodeControlError(encoded: EncodedControlError): Error {
  if (encoded.kind === "activity") {
    return new ActivityFailure(
      "Activity task failed",
      encoded.activityType,
      encoded.activityId,
      encoded.retryState,
      "opengeni-dbos-spike",
      decodeCause(encoded.cause),
    );
  }
  return decodeCause(encoded.failure);
}

/** mulberry32: a deterministic PRNG, so replay draws the same numbers. */
function seededRandom(seed: string): () => number {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i += 1) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function uuidFrom(random: () => number): string {
  const bytes = Array.from({ length: 16 }, () => Math.floor(random() * 256));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export class DbosSessionEngine {
  private readonly registrations = new Map<string, DbosTaskQueueRegistration>();
  private readonly runningTurns = new Map<string, OrchestratorActivityExecution>();
  private readonly timers: Array<ReturnType<typeof setInterval>> = [];
  private sessionWorkflow!: (input: LoopInput) => Promise<void>;
  private turnWorkflow!: (input: TurnInput) => Promise<EncodedOutcome>;
  private lastHeartbeatOkMs = performance.now();
  private healthySinceMs = performance.now();
  private launched = false;
  readonly schema: string;
  /** Counters for the bench: recoveries, orphan re-enqueues, self-fenced turns. */
  readonly stats = {
    recoveredExecutors: 0,
    recoveredWorkflows: 0,
    orphansEnqueued: 0,
    selfFenced: 0,
  };

  constructor(private readonly options: DbosEngineOptions) {
    this.schema = options.schema ?? SCHEMA_DEFAULT;
  }

  private opt<K extends keyof DbosEngineOptions>(
    key: K,
    fallback: NonNullable<DbosEngineOptions[K]>,
  ) {
    return (this.options[key] ?? fallback) as NonNullable<DbosEngineOptions[K]>;
  }

  /** Register a task queue's workflow and activities (before or after launch). */
  async register(registration: DbosTaskQueueRegistration): Promise<void> {
    this.registrations.set(registration.taskQueue, registration);
    if (this.launched) await this.registerQueues(registration);
  }

  private async registerQueues(registration: DbosTaskQueueRegistration): Promise<void> {
    const pollMs = this.opt("queuePollMs", 1000);
    await DBOS.registerQueue(dbosSessionQueue(registration.taskQueue), {
      workerConcurrency: registration.maxConcurrentLoops ?? 512,
      minPollingIntervalMs: pollMs,
      onConflict: "always_update",
    });
    await DBOS.registerQueue(dbosTurnQueue(registration.taskQueue), {
      workerConcurrency: registration.turnSlots ?? 8,
      minPollingIntervalMs: pollMs,
      onConflict: "always_update",
    });
  }

  async launch(): Promise<void> {
    if (this.options.adminUrl) {
      await DBOS.migrate(this.options.adminUrl, {
        schemaName: this.schema,
        applicationRole: "opengeni_app",
      });
      const { createDb } = await import("@opengeni/db");
      const admin = createDb(this.options.adminUrl, { max: 1 });
      try {
        await ensureDbosExecutorTable(admin.db);
      } finally {
        await admin.close();
      }
    }
    this.sessionWorkflow = DBOS.registerWorkflow(
      async (input: LoopInput): Promise<void> => {
        await this.runLoop(input);
      },
      { name: DBOS_SESSION_WORKFLOW },
    );
    this.turnWorkflow = DBOS.registerWorkflow(
      async (input: TurnInput): Promise<EncodedOutcome> => await this.runTurnWorkflow(input),
      { name: DBOS_TURN_WORKFLOW },
    );
    DBOS.setConfig({
      name: "opengeni",
      systemDatabaseUrl: this.options.appUrl,
      systemDatabaseSchemaName: this.schema,
      systemDatabasePoolSize: this.opt("poolSize", 10),
      executorID: this.options.executorId,
      applicationVersion: "dbos-session-spike",
      runAdminServer: false,
      runMigrations: false,
      logLevel: this.opt("logLevel", "warn"),
      ...(this.options.listenQueues ? { listenQueues: this.options.listenQueues } : {}),
    });
    await DBOS.launch();
    this.launched = true;
    for (const registration of this.registrations.values()) await this.registerQueues(registration);
    await this.heartbeat();
    const beat = this.opt("heartbeatEveryMs", 5_000);
    this.timers.push(setInterval(() => void this.heartbeat(), beat));
    if (this.options.selfFence && this.options.roles.includes("turn")) {
      // A heartbeat that hangs (a black-holed network) never fails: check the
      // age of the last successful one on a timer of its own.
      this.timers.push(setInterval(() => this.maybeSelfFence(), 1_000));
    }
    if (this.options.roles.includes("control")) {
      this.timers.push(setInterval(() => void this.recoverDeadExecutors(), beat));
      this.timers.push(
        setInterval(() => void this.enqueueOrphans(), this.opt("orphanSweepMs", 10_000)),
      );
    }
  }

  async shutdown(options: { deregister?: boolean } = {}): Promise<void> {
    for (const timer of this.timers) clearInterval(timer);
    this.timers.length = 0;
    for (const execution of this.runningTurns.values()) execution.cancel("WORKER_SHUTDOWN");
    if (options.deregister !== false) {
      await removeDbosExecutor(this.options.db, this.options.executorId).catch(() => undefined);
    }
    if (this.launched) await DBOS.shutdown();
    this.launched = false;
  }

  // -------------------------------------------------------------------------
  // Liveness and recovery (ours: DBOS has none without Conductor)

  private async heartbeat(): Promise<void> {
    try {
      await heartbeatDbosExecutor(this.options.db, {
        executorId: this.options.executorId,
        role: this.options.roles.join(","),
      });
      this.lastHeartbeatOkMs = performance.now();
    } catch (error) {
      this.healthySinceMs = Number.POSITIVE_INFINITY;
      this.options.warn?.("DBOS spike heartbeat failed", { error: String(error) });
      this.maybeSelfFence();
      return;
    }
    if (this.healthySinceMs === Number.POSITIVE_INFINITY) this.healthySinceMs = performance.now();
  }

  private maybeSelfFence(): void {
    if (!this.options.selfFence) return;
    const silentMs = performance.now() - this.lastHeartbeatOkMs;
    if (silentMs < this.opt("executorTimeoutMs", 60_000)) return;
    for (const execution of this.runningTurns.values()) {
      if (execution.cancelReason() === undefined) this.stats.selfFenced += 1;
      execution.cancel("TIMED_OUT");
    }
  }

  private async recoverDeadExecutors(): Promise<void> {
    const timeoutMs = this.opt("executorTimeoutMs", 60_000);
    // Outage safety, as ours: only a process healthy for a full timeout declares others dead.
    if (performance.now() - this.healthySinceMs < timeoutMs) return;
    try {
      const dead = await claimDeadDbosExecutors(this.options.db, { timeoutMs });
      if (dead.length === 0) return;
      const recovered = await DBOS.recoverWorkflows(dead);
      this.stats.recoveredExecutors += dead.length;
      this.stats.recoveredWorkflows += recovered.length;
    } catch (error) {
      this.options.warn?.("DBOS spike recovery failed", { error: String(error) });
    }
  }

  private async enqueueOrphans(): Promise<void> {
    for (const registration of this.registrations.values()) {
      if (!registration.workflow) continue;
      try {
        const orphans = await dbosOrphanedSessions(this.options.db, {
          taskQueue: registration.taskQueue,
          graceMs: 5_000,
          limit: 100,
          schema: this.schema,
        });
        for (const orphan of orphans) {
          await DBOS.startWorkflow(this.sessionWorkflow, {
            workflowID: dbosLoopWorkflowId(orphan.workflowId, orphan.generation),
            queueName: dbosSessionQueue(registration.taskQueue),
          })({ ...orphan, taskQueue: registration.taskQueue });
          this.stats.orphansEnqueued += 1;
        }
      } catch (error) {
        this.options.warn?.("DBOS spike orphan sweep failed", { error: String(error) });
      }
    }
  }

  // -------------------------------------------------------------------------
  // The session loop workflow

  private async runLoop(input: LoopInput): Promise<void> {
    const registration = this.registrations.get(input.taskQueue);
    if (!registration?.workflow) throw new Error(`no session workflow for ${input.taskQueue}`);
    const host = new DbosLoopHost(this, registration, input);
    await host.init();
    if (!host.live) return;
    try {
      await registration.workflow(host as unknown as SessionLoopHost);
    } catch (error) {
      if (isDbosControlFlow(error)) throw error;
      registration.onRunFailed?.({
        workflowId: input.workflowId,
        sessionId: input.sessionId,
        error,
      });
      await DBOS.runStep(() => failDbosSession(this.options.db, input), { name: "failSession" });
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // The turn workflow

  private async runTurnWorkflow(input: TurnInput): Promise<EncodedOutcome> {
    const dispatchId = DBOS.workflowID!;
    const outcome = await DBOS.runStep(() => this.runTurnStep(input, dispatchId), {
      name: "runAgentTurn",
    });
    await DBOS.send<WakeMessage>(
      input.parentId,
      { kind: "settled", dispatchId, outcome, atMs: Date.now() },
      WAKE_TOPIC,
      `settled:${dispatchId}`,
    );
    return outcome;
  }

  private async runTurnStep(input: TurnInput, dispatchId: string): Promise<EncodedOutcome> {
    const registration = this.registrations.get(input.taskQueue);
    if (this.opt("turnRecovery", "lost") === "lost") {
      // A second execution of this step means the first executor was
      // declared dead: report the heartbeat-timeout failure instead of
      // running the turn again (recoverDispatch starts a new attempt).
      const status = await DBOS.getWorkflowStatus(dispatchId);
      if ((status?.recoveryAttempts ?? 1) > 1) {
        return {
          kind: "failure",
          failure: {
            kind: "timeout",
            message: "activity Heartbeat timeout",
            timeoutType: "HEARTBEAT",
          },
        };
      }
    }
    const heartbeatTimeoutMs = this.opt("heartbeatTimeoutMs", 120_000);
    let lastHeartbeatMs = performance.now();
    const execution = createOrchestratorActivityExecution(
      {
        activityId: dispatchId,
        activityType: registration?.turnActivityType ?? "runAgentTurn",
        taskQueue: input.taskQueue,
        workflowId: input.workflowId,
        workflowRunId: input.runId,
        workflowType: "sessionWorkflow",
        attempt: 1,
        heartbeatTimeoutMs,
        startToCloseTimeoutMs: 30 * 24 * 60 * 60_000,
      },
      {
        heartbeat: () => {
          lastHeartbeatMs = performance.now();
        },
      },
    );
    const cancelSignal = DBOS.stepStatus?.cancelSignal;
    const onCancel = () => {
      this.options.onTurnEvent?.({ kind: "cancelled", dispatchId, atMs: Date.now() });
      execution.cancel("CANCELLED");
    };
    cancelSignal?.addEventListener("abort", onCancel, { once: true });
    this.runningTurns.set(dispatchId, execution);
    this.options.onTurnEvent?.({ kind: "start", dispatchId, atMs: Date.now() });
    // Our heartbeat watchdog: DBOS has no step heartbeat.
    let watchdog: ReturnType<typeof setInterval> | undefined;
    const heartbeatLost = new Promise<EncodedOutcome>((resolve) => {
      watchdog = setInterval(
        () => {
          if (performance.now() - lastHeartbeatMs <= heartbeatTimeoutMs) return;
          execution.cancel("TIMED_OUT");
          resolve({
            kind: "failure",
            failure: {
              kind: "timeout",
              message: "activity Heartbeat timeout",
              timeoutType: "HEARTBEAT",
            },
          });
        },
        Math.min(1_000, heartbeatTimeoutMs),
      );
    });
    try {
      if (!registration?.turn) throw new Error("runAgentTurn is not registered on this worker");
      const turn = registration.turn;
      const ran = runInOrchestratorActivityContext(execution, () => turn(input.start.turn)).then(
        (result): EncodedOutcome => ({ kind: "result", result: result ?? null }),
      );
      // The hung turn's late rejection is ignored once the watchdog reported it lost.
      ran.catch(() => undefined);
      return await Promise.race([ran, heartbeatLost]);
    } catch (error) {
      return {
        kind: "failure",
        failure: encodeActivityFailure(error, {
          cancelRequested: execution.cancelReason() !== undefined,
        }),
      };
    } finally {
      clearInterval(watchdog);
      cancelSignal?.removeEventListener("abort", onCancel);
      this.runningTurns.delete(dispatchId);
      this.options.onTurnEvent?.({ kind: "end", dispatchId, atMs: Date.now() });
    }
  }

  // Used by the host.
  get db(): Database {
    return this.options.db;
  }
  get recvPollMs(): number {
    return this.opt("recvPollMs", 10_000);
  }
  get loopWorkflow() {
    return this.sessionWorkflow;
  }
  get childTurnWorkflow() {
    return this.turnWorkflow;
  }
  warn(message: string, fields?: Record<string, unknown>): void {
    this.options.warn?.(message, fields);
  }
}

function isDbosControlFlow(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name ?? "";
  return name === "DBOSWorkflowConflictError" || name === "DBOSWorkflowCancelledError";
}

type StepResult<T> =
  | { ok: true; v: T; t: number }
  | { ok: false; e: EncodedControlError; t: number };

/**
 * The `SessionLoopHost` of a DBOS loop run. Everything that is not
 * deterministic goes through a DBOS step or recv (journaled), so a recovered
 * run replays to the same point: the counters come from `readSession` steps,
 * the clock from step and message timestamps, randomness from a PRNG seeded
 * with the workflow ID.
 */
class DbosLoopHost {
  readonly workflowId: string;
  readonly runId: string;
  readonly input: SessionLoopHost["input"];
  live = true;
  private row!: OrchestratorSessionRow;
  private clock = 0;
  private readonly rng: () => number;
  private readonly settled = new Map<string, TurnOutcome>();
  private readonly outcomeWaiters = new Map<string, (outcome: TurnOutcome) => void>();
  private readonly stop = new AbortController();

  constructor(
    private readonly engine: DbosSessionEngine,
    private readonly registration: DbosTaskQueueRegistration,
    private readonly loop: LoopInput,
  ) {
    this.workflowId = loop.workflowId;
    this.runId = `dbos:${DBOS.workflowID}`;
    this.rng = registration.random ?? seededRandom(DBOS.workflowID ?? loop.workflowId);
    this.input = {
      accountId: loop.accountId,
      workspaceId: loop.workspaceId,
      sessionId: loop.sessionId,
      ...(registration.capacityWakeJitterMaxMs !== undefined
        ? { capacityWakeJitterMaxMs: registration.capacityWakeJitterMaxMs }
        : {}),
    };
  }

  private async step<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const result = (await DBOS.runStep(
      async (): Promise<StepResult<T>> => {
        try {
          return { ok: true, v: await fn(), t: Date.now() };
        } catch (error) {
          return { ok: false, e: encodeControlError(error), t: Date.now() };
        }
      },
      { name },
    )) as StepResult<T>;
    this.clock = Math.max(this.clock, result.t);
    if (!result.ok) throw decodeControlError(result.e);
    return result.v;
  }

  async init(): Promise<void> {
    await this.refresh();
    // A generation that already closed (an orphan re-enqueue racing a signal).
    if (this.row && this.row.epoch !== this.loop.generation) this.live = false;
  }

  private async refresh(): Promise<void> {
    const row = await this.step("readSession", async () => {
      const read = await readOrchestratorSession(this.engine.db, this.loop.sessionId);
      return read;
    });
    if (!row) {
      this.live = false;
      // Keep the last view: a deleted row means the loop ends on its next close.
      this.row ??= {
        counters: { wake: 0, interruption: 0, approval: 0, capacity: 0, proof: 0 },
        pendingQuiescenceProofs: [],
        epoch: this.loop.generation,
        holdUntilMs: null,
      } as unknown as OrchestratorSessionRow;
      return;
    }
    this.row = row;
    this.clock = Math.max(this.clock, row.nowMs);
  }

  counters() {
    return this.row.counters;
  }
  pendingProofs() {
    return this.row.pendingQuiescenceProofs;
  }
  now(): number {
    return this.clock;
  }
  random(): number {
    return this.rng();
  }
  randomUUID(): string {
    return uuidFrom(this.rng);
  }
  get attached() {
    return undefined;
  }
  get holdUntilMs() {
    return null;
  }

  private deliver(message: WakeMessage): boolean {
    this.clock = Math.max(this.clock, message.atMs);
    if (message.kind !== "settled") return false;
    const outcome: TurnOutcome =
      message.outcome.kind === "result"
        ? { kind: "result", result: message.outcome.result }
        : {
            kind: "failure",
            error:
              message.outcome.failure.kind === "timeout" &&
              message.outcome.failure.timeoutType === "HEARTBEAT"
                ? lostTurnActivityFailure(message.dispatchId)
                : decodeTurnActivityFailure(message.outcome.failure, {
                    activityId: message.dispatchId,
                  }),
          };
    this.settled.set(message.dispatchId, outcome);
    const waiter = this.outcomeWaiters.get(message.dispatchId);
    if (waiter) {
      this.outcomeWaiters.delete(message.dispatchId);
      waiter(outcome);
    }
    return true;
  }

  async wait(
    predicate: () => boolean,
    timeoutMs: number | undefined,
    options?: WaitOptions,
  ): Promise<boolean> {
    if (predicate()) return true;
    if (options?.signal?.aborted) return false;
    if (timeoutMs !== undefined && timeoutMs <= 0) return false;
    const deadline = timeoutMs === undefined ? undefined : this.clock + timeoutMs;
    for (;;) {
      const remainingMs = deadline === undefined ? FOREVER_SECONDS * 1000 : deadline - this.clock;
      if (remainingMs <= 0) {
        await this.refresh();
        return predicate();
      }
      const message = await DBOS.recv<WakeMessage>(WAKE_TOPIC, {
        timeoutSeconds: remainingMs / 1000,
        pollingIntervalMs: this.engine.recvPollMs,
      });
      if (message === null) {
        this.clock = deadline ?? this.clock + remainingMs;
        // A lost NOTIFY must not turn a delivered signal into a timeout.
        await this.refresh();
        if (deadline !== undefined) return predicate();
        if (predicate()) return true;
        continue;
      }
      const settled = this.deliver(message);
      if (!settled) await this.refresh();
      if (predicate()) return true;
      if (options?.signal?.aborted) return false;
      // The loop races this wait against the turn's outcome: let it see it.
      if (settled && options?.parkTurn) return false;
    }
  }

  control<R>(name: string, value: unknown): Promise<R> {
    return this.activity<R>(name, CONTROL_ACTIVITY_OPTIONS, value);
  }

  private activity<R>(name: string, options: ControlActivityOptions, value: unknown): Promise<R> {
    const fn = this.registration.activities?.[name];
    if (!fn) throw new Error(`activity ${name} is not registered`);
    return this.step<R>(name, () =>
      runControlActivity<R>(
        fn,
        [value],
        options,
        {
          activityId: `${DBOS.workflowID}:${DBOS.stepID ?? 0}`,
          activityType: name,
          taskQueue: this.loop.taskQueue,
          workflowId: this.workflowId,
          workflowRunId: this.runId,
          workflowType: "sessionWorkflow",
        },
        this.stop.signal,
      ),
    );
  }

  async peek(value: unknown): Promise<unknown> {
    if (!this.live) return { kind: "deleted" };
    return await this.activity("peekSessionWork", PEEK_ACTIVITY_OPTIONS, value);
  }

  maybeContinueGoal(value: unknown): Promise<unknown> {
    return this.activity("maybeContinueGoal", GOAL_ACTIVITY_OPTIONS, value);
  }

  readonly turn = {
    dispatch: async (start: TurnDispatchStart): Promise<string> => {
      const dispatchId = `turn:${start.attemptId}`;
      await DBOS.startWorkflow(this.engine.childTurnWorkflow, {
        workflowID: dispatchId,
        queueName: dbosTurnQueue(this.loop.taskQueue),
      })({
        start,
        parentId: DBOS.workflowID!,
        taskQueue: this.loop.taskQueue,
        sessionId: this.loop.sessionId,
        workflowId: this.workflowId,
        runId: this.runId,
      });
      return dispatchId;
    },
    outcome: (dispatchId: string): Promise<TurnOutcome> => {
      const known = this.settled.get(dispatchId);
      if (known) return Promise.resolve(known);
      return new Promise((resolve) => this.outcomeWaiters.set(dispatchId, resolve));
    },
    cancel: async (dispatchId: string): Promise<void> => {
      this.outcomeWaiters.delete(dispatchId);
      await DBOS.cancelWorkflow(dispatchId);
    },
    processed: async (_dispatchId: string): Promise<void> => {
      // The journal records that this run consumed the outcome.
    },
  };

  async close(options?: { remove?: boolean }): Promise<boolean> {
    // The row is gone (session deleted): nothing left to release.
    if (!this.live) return true;
    const counters = this.row.counters;
    const closed = await this.step("closeSession", () =>
      closeDbosSession(this.engine.db, {
        sessionId: this.loop.sessionId,
        generation: this.loop.generation,
        counters,
        ...(options?.remove ? { remove: true } : {}),
      }),
    );
    if (closed) return true;
    await this.refresh();
    return false;
  }

  fenced(): boolean {
    return false;
  }

  async removeProof(key: string): Promise<void> {
    await this.step("removeProof", () =>
      removeOrchestratorQuiescenceProof(this.engine.db, { sessionId: this.loop.sessionId, key }),
    );
    this.row = {
      ...this.row,
      pendingQuiescenceProofs: this.row.pendingQuiescenceProofs.filter(
        (proof) => `${proof.attemptId}:${proof.workflowRunId}:${proof.activityId}` !== key,
      ),
    };
  }

  get appliedSettlement() {
    if (!this.registration.activities?.readAppliedSessionInterruption) return undefined;
    return async (attemptId: string) => {
      const result = await this.control<{ applied: "paused" | "continue" | null }>(
        "readAppliedSessionInterruption",
        {
          accountId: this.loop.accountId,
          workspaceId: this.loop.workspaceId,
          sessionId: this.loop.sessionId,
          attemptId,
          workflowId: this.workflowId,
        },
      );
      return result.applied;
    };
  }

  warn(message: string, fields?: Record<string, unknown>): void {
    this.engine.warn(message, { surface: "dbos_spike", sessionId: this.loop.sessionId, ...fields });
  }
}

// ---------------------------------------------------------------------------
// The signal side (API and activities): counters on our row, then a DBOS
// enqueue (new generation) or send (wake an open one).

export type DbosSignaller = {
  signal: (
    db: Database,
    input: Parameters<typeof import("./sql").signalDbosSessionRow>[1],
  ) => Promise<{ delivered: boolean }>;
  close: () => Promise<void>;
};

export async function createDbosSignaller(options: {
  appUrl: string;
  schema?: string;
  poolSize?: number;
}): Promise<DbosSignaller> {
  const { signalDbosSessionRow } = await import("./sql");
  const client = await DBOSClient.create({
    systemDatabaseUrl: options.appUrl,
    systemDatabaseSchemaName: options.schema ?? SCHEMA_DEFAULT,
    systemDatabasePoolSize: options.poolSize ?? 4,
    applicationName: "opengeni",
  });
  const enqueue = (input: Parameters<DbosSignaller["signal"]>[1], generation: number) =>
    client.enqueue(
      {
        queueName: dbosSessionQueue(input.taskQueue),
        workflowName: DBOS_SESSION_WORKFLOW,
        workflowID: dbosLoopWorkflowId(input.workflowId, generation),
        appVersion: "dbos-session-spike",
      },
      {
        sessionId: input.sessionId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        workflowId: input.workflowId,
        taskQueue: input.taskQueue,
        generation,
      } satisfies LoopInput,
    );
  return {
    signal: async (db, input) => {
      const row = await signalDbosSessionRow(db, input);
      if (!row) return { delivered: false };
      const workflowID = dbosLoopWorkflowId(input.workflowId, row.generation);
      if (!row.wasOpen) {
        await enqueue(input, row.generation);
        return { delivered: true };
      }
      try {
        await client.send<WakeMessage>(
          workflowID,
          { kind: "signal", atMs: Date.now() },
          WAKE_TOPIC,
        );
      } catch (error) {
        // The open generation has no workflow yet (its signaller died before
        // enqueueing): enqueue it now.
        if ((error as { name?: string }).name !== "DBOSNonExistentWorkflowError") throw error;
        await enqueue(input, row.generation);
      }
      return { delivered: true };
    },
    close: () => client.destroy(),
  };
}
