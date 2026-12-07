import { randomUUID } from "node:crypto";
import { TemporalFailure } from "@temporalio/workflow";
import { hostname } from "node:os";
import {
  abandonOrchestratorSessionLease,
  claimDueOrchestratorSessions,
  findUnprocessedOrchestratorTurnDispatch,
  insertOrchestratorTurnDispatch,
  markOrchestratorTurnDispatchProcessed,
  ORCHESTRATOR_DISPATCH_CHANNEL,
  ORCHESTRATOR_WAKE_CHANNEL,
  ORCHESTRATOR_WAKE_OUTBOX_CHANNEL,
  orchestratorSessionFenceHolds,
  readOrchestratorSession,
  readOrchestratorTurnDispatches,
  releaseOrchestratorSession,
  removeOrchestratorQuiescenceProof,
  renewOrchestratorSessionLeases,
  requestOrchestratorTurnCancel,
  sameOrchestratorCounters,
  sessionWorkflowWakesDue,
  sweepOrchestratorTurnDispatches,
  type Database,
  type OrchestratorNotification,
  type OrchestratorNotificationSource,
  type OrchestratorSessionRow,
  type OrchestratorTurnDispatchRow,
} from "@opengeni/db";
import {
  CONTROL_ACTIVITY_OPTIONS,
  GOAL_ACTIVITY_OPTIONS,
  PEEK_ACTIVITY_OPTIONS,
  runControlActivity,
  SessionLoopStopped,
  type ControlActivityOptions,
} from "./activity-runner";
import {
  decodeTurnActivityFailure,
  isEncodedFailure,
  lostTurnActivityFailure,
} from "./failure-codec";
import {
  runSessionLoop,
  type AttachedTurn,
  type SessionLoopHost,
  type TurnDispatchStart,
  type TurnOutcome,
  type WaitOptions,
} from "./session-loop";
import { observeOrchestratorStage, type OrchestratorObservability } from "./metrics";

type ActivityRecord = Record<string, (...args: never[]) => Promise<unknown>>;

export type PostgresSessionCoordinatorOptions = {
  db: Database;
  /** Control queue (the Temporal base task queue name). */
  taskQueue: string;
  /** Turn queue; defaults to `<taskQueue>-turns`. */
  turnTaskQueue?: string;
  /** The control activities (the same object a Temporal control worker registers). */
  activities: object;
  notifications?: OrchestratorNotificationSource;
  observability?: OrchestratorObservability;
  owner?: string;
  /** Concurrent session loops this process runs. */
  maxConcurrentLoops?: number;
  leaseMs?: number;
  renewEveryMs?: number;
  claimPollMs?: number;
  dispatchPollMs?: number;
  /** Waits longer than this release the lease with a durable timer. */
  parkAfterMs?: number;
  sweepEveryMs?: number;
  dispatchRetentionMs?: number;
  /** Deliver the workflow-wake outbox from this process. */
  wakeOutboxPump?: boolean;
  /**
   * A run ended with a workflow-level failure (Temporal: the execution
   * failed). Diagnostics and tests; the run is already closed.
   */
  onRunFailed?: (run: {
    sessionId: string;
    workflowId: string;
    runId: string;
    error: unknown;
  }) => void;
  wakeOutboxPollMs?: number;
  random?: () => number;
  /** Test-only ceiling for capacity-wake jitter (the workflow input of the same name). */
  capacityWakeJitterMaxMs?: number;
};

export const ORCHESTRATOR_DEFAULTS = {
  maxConcurrentLoops: 512,
  leaseMs: 30_000,
  renewEveryMs: 10_000,
  claimPollMs: 1_000,
  dispatchPollMs: 2_000,
  parkAfterMs: 60_000,
  sweepEveryMs: 5_000,
  dispatchRetentionMs: 24 * 60 * 60_000,
  wakeOutboxPollMs: 5_000,
} as const;

/** The loop released its lease with a durable timer; the next claim resumes it. */
class SessionLoopParked extends Error {
  constructor() {
    super("session loop parked");
    this.name = "SessionLoopParked";
  }
}

type Waiter = {
  predicate: () => boolean;
  resolve: (value: boolean) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
};

type LoopState = {
  sessionId: string;
  epoch: number;
  runId: string;
  row: OrchestratorSessionRow;
  stop: AbortController;
  waiters: Set<Waiter>;
  /** Why the last peek answered `deleted`, when it was the ownership fence. */
  deletedBy: "fence" | "handover" | null;
  refreshing: Promise<void> | null;
  refreshAgain: boolean;
  /** When this loop last saw a wake (for the loop-to-dispatch stage). */
  lastWakeObservedAtMs: number | null;
  done: Promise<void>;
};

export function defaultOrchestratorOwner(role: string): string {
  return `${role}:${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`.slice(0, 255);
}

/**
 * Runs session loops for one control queue: claims due sessions, keeps their
 * leases, feeds them counters and turn outcomes, sweeps lost turns and
 * delivers the workflow-wake outbox. One instance per control process.
 */
export class PostgresSessionCoordinator {
  readonly owner: string;
  private readonly db: Database;
  private readonly taskQueue: string;
  private readonly turnTaskQueue: string;
  private readonly activities: ActivityRecord;
  private readonly options: Required<
    Pick<
      PostgresSessionCoordinatorOptions,
      | "maxConcurrentLoops"
      | "leaseMs"
      | "renewEveryMs"
      | "claimPollMs"
      | "dispatchPollMs"
      | "parkAfterMs"
      | "sweepEveryMs"
      | "dispatchRetentionMs"
      | "wakeOutboxPollMs"
    >
  >;
  private readonly loops = new Map<string, LoopState>();
  private readonly watched = new Map<string, Array<(row: OrchestratorTurnDispatchRow) => void>>();
  private readonly timers: Array<ReturnType<typeof setInterval>> = [];
  private readonly lifetime = new AbortController();
  private unsubscribe: (() => void) | undefined;
  private claiming: Promise<void> | null = null;
  private claimAgain = false;
  private outboxRunning: Promise<void> | null = null;
  private outboxAgain = false;
  private started = false;
  private stopping = false;
  private lastError: { atMs: number; message: string } | null = null;

  constructor(private readonly config: PostgresSessionCoordinatorOptions) {
    this.db = config.db;
    this.taskQueue = config.taskQueue;
    this.turnTaskQueue = config.turnTaskQueue ?? `${config.taskQueue}-turns`;
    this.activities = config.activities as ActivityRecord;
    this.owner = config.owner ?? defaultOrchestratorOwner("control");
    this.options = {
      maxConcurrentLoops: config.maxConcurrentLoops ?? ORCHESTRATOR_DEFAULTS.maxConcurrentLoops,
      leaseMs: config.leaseMs ?? ORCHESTRATOR_DEFAULTS.leaseMs,
      renewEveryMs: config.renewEveryMs ?? ORCHESTRATOR_DEFAULTS.renewEveryMs,
      claimPollMs: config.claimPollMs ?? ORCHESTRATOR_DEFAULTS.claimPollMs,
      dispatchPollMs: config.dispatchPollMs ?? ORCHESTRATOR_DEFAULTS.dispatchPollMs,
      parkAfterMs: config.parkAfterMs ?? ORCHESTRATOR_DEFAULTS.parkAfterMs,
      sweepEveryMs: config.sweepEveryMs ?? ORCHESTRATOR_DEFAULTS.sweepEveryMs,
      dispatchRetentionMs: config.dispatchRetentionMs ?? ORCHESTRATOR_DEFAULTS.dispatchRetentionMs,
      wakeOutboxPollMs: config.wakeOutboxPollMs ?? ORCHESTRATOR_DEFAULTS.wakeOutboxPollMs,
    };
    if (this.options.renewEveryMs * 2 >= this.options.leaseMs) {
      throw new Error("orchestrator lease must outlive at least two renewals");
    }
  }

  /** Sessions this process currently runs. */
  get activeLoops(): number {
    return this.loops.size;
  }

  /** Readiness: started, not stopping, and no recent claim/renewal failure. */
  health(): { ok: boolean; activeLoops: number; lastError?: string } {
    const recentError =
      this.lastError && Date.now() - this.lastError.atMs < this.options.leaseMs
        ? this.lastError.message
        : undefined;
    return {
      ok: this.started && !this.stopping && recentError === undefined,
      activeLoops: this.loops.size,
      ...(recentError ? { lastError: recentError } : {}),
    };
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.unsubscribe = this.config.notifications?.subscribe((event) => this.onNotification(event));
    const every = (ms: number, fn: () => void) => {
      const timer = setInterval(fn, ms);
      timer.unref?.();
      this.timers.push(timer);
    };
    every(this.options.claimPollMs, () => this.kickClaim());
    every(this.options.renewEveryMs, () => void this.renewLeases());
    every(this.options.dispatchPollMs, () => void this.pollDispatches([...this.watched.keys()]));
    every(this.options.sweepEveryMs, () => void this.sweep());
    if (this.config.wakeOutboxPump !== false && this.activities.dispatchSessionWorkflowWakes) {
      every(this.options.wakeOutboxPollMs, () => void this.maybePumpWakeOutbox());
    }
    this.kickClaim();
  }

  /** Stop claiming, end every loop at its next wait and hand its lease back. */
  async shutdown(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    for (const timer of this.timers) clearInterval(timer);
    this.unsubscribe?.();
    const loops = [...this.loops.values()];
    for (const loop of loops) this.stopLoop(loop, "shutdown");
    await Promise.allSettled(loops.map((loop) => loop.done));
    await this.claiming?.catch(() => undefined);
    await this.outboxRunning?.catch(() => undefined);
    this.lifetime.abort("shutdown");
  }

  private recordError(message: string, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    this.lastError = { atMs: Date.now(), message: `${message}: ${detail}` };
    this.config.observability?.warn?.(message, {
      surface: "postgres_orchestrator",
      error: detail,
    });
  }

  private onNotification(event: OrchestratorNotification): void {
    if (event.type === "connected") {
      // Anything sent while not listening is picked up by the polls; claim
      // and re-read at once instead of waiting for them.
      this.kickClaim();
      for (const loop of this.loops.values()) this.scheduleRefresh(loop);
      return;
    }
    if (event.type !== "notification") return;
    if (event.channel === ORCHESTRATOR_WAKE_CHANNEL && event.sessionId) {
      const loop = this.loops.get(event.sessionId);
      if (loop) this.scheduleRefresh(loop);
      else if (!event.taskQueue || event.taskQueue === this.taskQueue) this.kickClaim();
      return;
    }
    if (event.channel === ORCHESTRATOR_DISPATCH_CHANNEL && event.id && this.watched.has(event.id)) {
      void this.pollDispatches([event.id]);
      return;
    }
    if (event.channel === ORCHESTRATOR_WAKE_OUTBOX_CHANNEL) void this.pumpWakeOutbox();
  }

  // -------------------------------------------------------------------------
  // Claiming

  kickClaim(): void {
    if (this.stopping || !this.started) return;
    if (this.claiming) {
      this.claimAgain = true;
      return;
    }
    this.claiming = (async () => {
      // Yield first: a body that ends synchronously would run its `finally`
      // before this promise is stored and leave the single-flight flag set.
      await Promise.resolve();
      try {
        do {
          this.claimAgain = false;
          const free = this.options.maxConcurrentLoops - this.loops.size;
          if (free <= 0) break;
          const limit = Math.min(free, 64);
          const rows = await claimDueOrchestratorSessions(this.db, {
            taskQueue: this.taskQueue,
            owner: this.owner,
            leaseMs: this.options.leaseMs,
            limit,
          });
          for (const row of rows) await this.startLoop(row);
          if (rows.length === limit) this.claimAgain = true;
        } while (this.claimAgain && !this.stopping);
      } catch (error) {
        this.recordError("Postgres orchestrator claim failed", error);
      } finally {
        this.claiming = null;
      }
    })();
  }

  private async startLoop(row: OrchestratorSessionRow): Promise<void> {
    if (this.stopping) {
      await abandonOrchestratorSessionLease(this.db, {
        sessionId: row.sessionId,
        epoch: row.epoch,
        owner: this.owner,
      }).catch(() => undefined);
      return;
    }
    if (row.nextWakeAtMs !== null) {
      const signalMadeDue = row.lastSignalAtMs !== null && row.lastSignalAtMs >= row.nextWakeAtMs;
      if (signalMadeDue) {
        observeOrchestratorStage(
          this.config.observability,
          "wake_to_loop",
          row.nowMs - row.lastSignalAtMs!,
        );
      } else {
        observeOrchestratorStage(
          this.config.observability,
          "timer_lateness",
          row.nowMs - row.nextWakeAtMs,
        );
      }
    }
    if (row.accountId === null) {
      // Unreachable: a Postgres-owned row always records its account (check
      // constraint). Leave it for an operator rather than guess.
      this.recordError("Postgres orchestrator claimed a session without an account", row.sessionId);
      await abandonOrchestratorSessionLease(this.db, {
        sessionId: row.sessionId,
        epoch: row.epoch,
        owner: this.owner,
        delayMs: 60_000,
      }).catch(() => undefined);
      return;
    }
    let attached: AttachedTurn | undefined;
    try {
      const pending = await findUnprocessedOrchestratorTurnDispatch(this.db, row.sessionId);
      if (pending) attached = attachedTurn(pending);
    } catch (error) {
      this.recordError("Postgres orchestrator re-attach read failed", error);
      await abandonOrchestratorSessionLease(this.db, {
        sessionId: row.sessionId,
        epoch: row.epoch,
        owner: this.owner,
        delayMs: 5_000,
      }).catch(() => undefined);
      return;
    }
    const state: LoopState = {
      sessionId: row.sessionId,
      epoch: row.epoch,
      runId: row.runId ?? `pg:${randomUUID()}`,
      row,
      stop: new AbortController(),
      waiters: new Set(),
      deletedBy: null,
      refreshing: null,
      refreshAgain: false,
      lastWakeObservedAtMs: Date.now(),
      done: Promise.resolve(),
    };
    this.loops.set(row.sessionId, state);
    const host = this.createHost(state, attached);
    state.done = runSessionLoop(host).then(
      () => this.finishLoop(state, "closed"),
      (error: unknown) => this.finishLoop(state, error),
    );
  }

  private async finishLoop(state: LoopState, outcome: "closed" | unknown): Promise<void> {
    for (const waiter of state.waiters) waiter.cleanup();
    state.waiters.clear();
    try {
      if (outcome === "closed" || outcome instanceof SessionLoopParked) return;
      if (outcome instanceof SessionLoopStopped) {
        if (outcome.reason === "shutdown") {
          await abandonOrchestratorSessionLease(this.db, {
            sessionId: state.sessionId,
            epoch: state.epoch,
            owner: this.owner,
          });
        }
        return;
      }
      if (outcome instanceof TemporalFailure) {
        // An activity or application failure escaped the workflow code:
        // Temporal fails the execution and the next signal-with-start begins
        // a new run. Close the same way; a signal that raced the failure
        // (counters moved) keeps the row due, so that new run starts at once.
        this.recordError("Postgres session run failed", outcome);
        try {
          this.config.onRunFailed?.({
            sessionId: state.sessionId,
            workflowId: state.row.workflowId,
            runId: state.runId,
            error: outcome,
          });
        } catch {
          // Diagnostics only.
        }
        const closed = await releaseOrchestratorSession(this.db, {
          sessionId: state.sessionId,
          epoch: state.epoch,
          owner: this.owner,
          counters: state.row.counters,
          nextWakeAtMs: null,
        });
        if (!closed) {
          await abandonOrchestratorSessionLease(this.db, {
            sessionId: state.sessionId,
            epoch: state.epoch,
            owner: this.owner,
          });
        }
        return;
      }
      // A loop that failed outside its activities (a bug or a database
      // outage) hands its lease back with a short delay, as Temporal retries
      // a failed workflow task.
      this.recordError("Postgres session loop failed", outcome);
      await abandonOrchestratorSessionLease(this.db, {
        sessionId: state.sessionId,
        epoch: state.epoch,
        owner: this.owner,
        delayMs: 5_000,
      });
    } catch (error) {
      this.recordError("Postgres orchestrator lease release failed", error);
    } finally {
      if (this.loops.get(state.sessionId) === state) this.loops.delete(state.sessionId);
      this.kickClaim();
    }
  }

  private stopLoop(state: LoopState, reason: string): void {
    if (state.stop.signal.aborted) return;
    state.stop.abort(reason);
    const error = new SessionLoopStopped(reason);
    for (const waiter of [...state.waiters]) {
      waiter.cleanup();
      waiter.reject(error);
    }
    state.waiters.clear();
  }

  // -------------------------------------------------------------------------
  // Counters

  private applyRow(state: LoopState, row: OrchestratorSessionRow): void {
    if (row.epoch !== state.epoch || row.leaseOwner !== this.owner || row.backend !== "postgres") {
      this.stopLoop(state, "lease lost");
      return;
    }
    const changed = !sameOrchestratorCounters(row.counters, state.row.counters);
    state.row = row;
    if (changed) {
      state.lastWakeObservedAtMs = Date.now();
      if (row.lastSignalAtMs !== null) {
        observeOrchestratorStage(
          this.config.observability,
          "wake_to_loop",
          row.nowMs - row.lastSignalAtMs,
        );
      }
    }
    this.evaluateWaiters(state);
  }

  private evaluateWaiters(state: LoopState): void {
    for (const waiter of [...state.waiters]) {
      let ready = false;
      try {
        ready = waiter.predicate();
      } catch (error) {
        waiter.cleanup();
        waiter.reject(error);
        continue;
      }
      if (ready) {
        waiter.cleanup();
        waiter.resolve(true);
      }
    }
  }

  private scheduleRefresh(state: LoopState): Promise<void> {
    if (state.refreshing) {
      state.refreshAgain = true;
      return state.refreshing;
    }
    state.refreshing = (async () => {
      // Yield first: a body that ends synchronously would run its `finally`
      // before this promise is stored and leave the single-flight flag set.
      await Promise.resolve();
      try {
        do {
          state.refreshAgain = false;
          if (state.stop.signal.aborted) return;
          const row = await readOrchestratorSession(this.db, state.sessionId);
          if (!row) {
            this.stopLoop(state, "lease lost");
            return;
          }
          this.applyRow(state, row);
        } while (state.refreshAgain);
      } catch (error) {
        this.recordError("Postgres orchestrator session read failed", error);
      } finally {
        state.refreshing = null;
      }
    })();
    return state.refreshing;
  }

  private async renewLeases(): Promise<void> {
    const loops = [...this.loops.values()].filter((loop) => !loop.stop.signal.aborted);
    if (loops.length === 0) return;
    try {
      const rows = await renewOrchestratorSessionLeases(this.db, {
        owner: this.owner,
        leaseMs: this.options.leaseMs,
        sessions: loops.map((loop) => ({ sessionId: loop.sessionId, epoch: loop.epoch })),
      });
      const held = new Map(rows.map((row) => [row.sessionId, row]));
      for (const loop of loops) {
        const row = held.get(loop.sessionId);
        if (row) this.applyRow(loop, row);
        else if (this.loops.get(loop.sessionId) === loop) this.stopLoop(loop, "lease lost");
      }
    } catch (error) {
      this.recordError("Postgres orchestrator lease renewal failed", error);
    }
  }

  // -------------------------------------------------------------------------
  // Turn outcomes

  private watchDispatch(id: string): Promise<OrchestratorTurnDispatchRow> {
    return new Promise((resolve) => {
      const list = this.watched.get(id) ?? [];
      list.push(resolve);
      this.watched.set(id, list);
      void this.pollDispatches([id]);
    });
  }

  private async pollDispatches(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    try {
      const rows = await readOrchestratorTurnDispatches(this.db, ids);
      for (const row of rows) {
        if (row.state === "queued" || row.state === "running") continue;
        const resolvers = this.watched.get(row.id);
        if (!resolvers) continue;
        this.watched.delete(row.id);
        for (const resolve of resolvers) resolve(row);
      }
    } catch (error) {
      this.recordError("Postgres orchestrator dispatch read failed", error);
    }
  }

  private async sweep(): Promise<void> {
    try {
      await sweepOrchestratorTurnDispatches(this.db, {
        retentionMs: this.options.dispatchRetentionMs,
        purgeLimit: 500,
      });
    } catch (error) {
      this.recordError("Postgres orchestrator sweep failed", error);
    }
  }

  // -------------------------------------------------------------------------
  // Workflow-wake outbox

  private async maybePumpWakeOutbox(): Promise<void> {
    if (this.outboxRunning || this.stopping) return;
    try {
      if (await sessionWorkflowWakesDue(this.db)) await this.pumpWakeOutbox();
    } catch (error) {
      this.recordError("Postgres orchestrator wake outbox probe failed", error);
    }
  }

  private pumpWakeOutbox(): Promise<void> {
    const dispatch = this.activities.dispatchSessionWorkflowWakes;
    if (!dispatch || this.stopping || this.config.wakeOutboxPump === false)
      return Promise.resolve();
    if (this.outboxRunning) {
      this.outboxAgain = true;
      return this.outboxRunning;
    }
    this.outboxRunning = (async () => {
      // Yield first: a body that ends synchronously would run its `finally`
      // before this promise is stored and leave the single-flight flag set.
      await Promise.resolve();
      try {
        do {
          this.outboxAgain = false;
          await runControlActivity(
            dispatch,
            [],
            { ...CONTROL_ACTIVITY_OPTIONS, startToCloseTimeoutMs: 5 * 60_000, maximumAttempts: 1 },
            {
              activityId: randomUUID(),
              activityType: "dispatchSessionWorkflowWakes",
              taskQueue: this.taskQueue,
              workflowId: "session-workflow-wake-dispatcher",
              workflowRunId: `pg:${randomUUID()}`,
              workflowType: "sessionWorkflowWakeDispatcherWorkflow",
            },
            this.lifetime.signal,
          );
        } while (this.outboxAgain && !this.stopping);
      } catch (error) {
        if (!(error instanceof SessionLoopStopped))
          this.recordError("Postgres orchestrator wake outbox delivery failed", error);
      } finally {
        this.outboxRunning = null;
      }
    })();
    return this.outboxRunning;
  }

  // -------------------------------------------------------------------------
  // The loop host

  private createHost(state: LoopState, attached: AttachedTurn | undefined): SessionLoopHost {
    const row = state.row;
    const stop = state.stop.signal;
    const identity = (activityType: string) => ({
      activityId: randomUUID(),
      activityType,
      taskQueue: this.taskQueue,
      workflowId: row.workflowId,
      workflowRunId: state.runId,
      workflowType: "sessionWorkflow",
    });
    const call = <T>(name: string, options: ControlActivityOptions, args: unknown[]) => {
      const fn = this.activities[name];
      if (!fn) throw new Error(`activity ${name} is not registered`);
      return runControlActivity<T>(fn, args, options, identity(name), stop);
    };
    const wait = (predicate: () => boolean, timeoutMs: number | undefined, options?: WaitOptions) =>
      this.wait(state, predicate, timeoutMs, options);
    return {
      input: {
        accountId: row.accountId!,
        workspaceId: row.workspaceId,
        sessionId: row.sessionId,
        ...(this.config.capacityWakeJitterMaxMs !== undefined
          ? { capacityWakeJitterMaxMs: this.config.capacityWakeJitterMaxMs }
          : {}),
      },
      workflowId: row.workflowId,
      runId: state.runId,
      counters: () => state.row.counters,
      pendingProofs: () => state.row.pendingQuiescenceProofs,
      wait,
      control: (name, value) => call(name, CONTROL_ACTIVITY_OPTIONS, [value]),
      peek: async (value) => {
        if (stop.aborted) throw new SessionLoopStopped(String(stop.reason));
        const fence = await orchestratorSessionFenceHolds(this.db, {
          sessionId: state.sessionId,
          epoch: state.epoch,
          owner: this.owner,
        });
        if (!fence.holds) {
          state.deletedBy = "fence";
          return { kind: "deleted" } as never;
        }
        if (fence.handoverRequested) {
          state.deletedBy = "handover";
          return { kind: "deleted" } as never;
        }
        state.deletedBy = null;
        return await call("peekSessionWork", PEEK_ACTIVITY_OPTIONS, [value]);
      },
      maybeContinueGoal: (value) => call("maybeContinueGoal", GOAL_ACTIVITY_OPTIONS, [value]),
      turn: {
        dispatch: async (start: TurnDispatchStart) => {
          const dispatchId = randomUUID();
          const inserted = await insertOrchestratorTurnDispatch(this.db, {
            id: dispatchId,
            attemptId: start.attemptId,
            sessionId: state.sessionId,
            workflowRunId: state.runId,
            epoch: state.epoch,
            owner: this.owner,
            leaseMs: this.options.leaseMs,
            taskQueue: this.turnTaskQueue,
            input: start,
          });
          if (!inserted) {
            this.stopLoop(state, "lease lost");
            throw new SessionLoopStopped("lease lost");
          }
          if (state.lastWakeObservedAtMs !== null) {
            observeOrchestratorStage(
              this.config.observability,
              "loop_to_dispatch",
              Date.now() - state.lastWakeObservedAtMs,
            );
            state.lastWakeObservedAtMs = null;
          }
          return dispatchId;
        },
        outcome: async (dispatchId): Promise<TurnOutcome> =>
          turnOutcome(await this.watchDispatch(dispatchId)),
        cancel: async (dispatchId) => {
          this.watched.delete(dispatchId);
          await requestOrchestratorTurnCancel(this.db, dispatchId);
        },
        processed: async (dispatchId) => {
          await markOrchestratorTurnDispatchProcessed(this.db, dispatchId);
        },
      },
      close: async (options) => {
        if (stop.aborted) throw new SessionLoopStopped(String(stop.reason));
        const released = await releaseOrchestratorSession(this.db, {
          sessionId: state.sessionId,
          epoch: state.epoch,
          owner: this.owner,
          counters: state.row.counters,
          nextWakeAtMs: null,
          // A handover closes the loop but keeps the row for the flip.
          remove: options?.remove === true && state.deletedBy === null,
        });
        if (released) {
          this.stopLoop(state, "closed");
          return true;
        }
        await this.scheduleRefresh(state);
        if (stop.aborted) throw new SessionLoopStopped(String(stop.reason));
        return false;
      },
      fenced: () => state.deletedBy === "fence",
      removeProof: async (key) => {
        await removeOrchestratorQuiescenceProof(this.db, { sessionId: state.sessionId, key });
        state.row = {
          ...state.row,
          pendingQuiescenceProofs: state.row.pendingQuiescenceProofs.filter(
            (proof) => `${proof.attemptId}:${proof.workflowRunId}:${proof.activityId}` !== key,
          ),
        };
      },
      ...(attached ? { attached } : {}),
      holdUntilMs: row.holdUntilMs,
      now: () => Date.now(),
      random: this.config.random ?? Math.random,
      warn: (message, fields) =>
        this.config.observability?.warn?.(message, {
          surface: "postgres_orchestrator",
          sessionId: state.sessionId,
          ...fields,
        }),
    };
  }

  private async wait(
    state: LoopState,
    predicate: () => boolean,
    timeoutMs: number | undefined,
    options?: WaitOptions,
  ): Promise<boolean> {
    const stop = state.stop.signal;
    if (stop.aborted) throw new SessionLoopStopped(String(stop.reason));
    if (predicate()) return true;
    if (options?.signal?.aborted) return false;
    if (timeoutMs !== undefined && timeoutMs <= 0) return false;
    if (options?.park && (timeoutMs === undefined || timeoutMs > this.options.parkAfterMs)) {
      // No deadline: parked until the next signal ('infinity' is never due by time).
      const deadline = timeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + timeoutMs;
      // A failed compare-and-set means a signal landed: re-read and decide
      // again. Bounded, then wait in memory (the renewal keeps the counters fresh).
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const released = await releaseOrchestratorSession(this.db, {
          sessionId: state.sessionId,
          epoch: state.epoch,
          owner: this.owner,
          counters: state.row.counters,
          nextWakeAtMs: deadline,
          holdUntilMs: options.park.holdUntilMs ?? null,
        });
        if (released) {
          this.stopLoop(state, "parked");
          throw new SessionLoopParked();
        }
        await this.scheduleRefresh(state);
        if (stop.aborted) throw new SessionLoopStopped(String(stop.reason));
        if (predicate()) return true;
      }
    }
    return await new Promise<boolean>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const dueAtMs = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
      const onAbort = () => {
        waiter.cleanup();
        resolve(false);
      };
      const waiter: Waiter = {
        predicate,
        resolve,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          options?.signal?.removeEventListener("abort", onAbort);
          state.waiters.delete(waiter);
        },
      };
      state.waiters.add(waiter);
      options?.signal?.addEventListener("abort", onAbort, { once: true });
      if (dueAtMs !== undefined) {
        timer = setTimeout(() => {
          observeOrchestratorStage(
            this.config.observability,
            "timer_lateness",
            Date.now() - dueAtMs,
          );
          // A lost NOTIFY must not turn a delivered signal into a timeout:
          // re-read the counters before answering.
          void this.scheduleRefresh(state).then(() => {
            if (!state.waiters.has(waiter)) return;
            waiter.cleanup();
            let ready = false;
            try {
              ready = predicate();
            } catch (error) {
              reject(error);
              return;
            }
            resolve(ready);
          });
        }, timeoutMs);
      }
    });
  }
}

function attachedTurn(row: OrchestratorTurnDispatchRow): AttachedTurn {
  const start = row.input as TurnDispatchStart;
  return { ...start, dispatchId: row.id };
}

function turnOutcome(row: OrchestratorTurnDispatchRow): TurnOutcome {
  if (row.state === "completed") {
    return { kind: "result", result: row.result as never };
  }
  if (row.state === "lost") return { kind: "failure", error: lostTurnActivityFailure(row.id) };
  const failure = isEncodedFailure(row.failure)
    ? row.failure
    : {
        kind: "application" as const,
        message: "Activity task failed",
        type: null,
        nonRetryable: false,
        details: [],
      };
  return { kind: "failure", error: decodeTurnActivityFailure(failure, { activityId: row.id }) };
}
