import { flushOrchestratorHints } from "../wake/hints";
import {
  completeOrchestratorTurnDispatch,
  describeOrchestratorError,
  ORCHESTRATOR_CANCEL_CHANNEL,
  ORCHESTRATOR_DISPATCH_CHANNEL,
  pickupOrchestratorTurnDispatches,
  readOrchestratorTurnDispatch,
  releaseUnstartedDispatches,
  renewOrchestratorTurnDispatchLeases,
  type OrchestratorTurnDispatchRow,
} from "../sql/sessions";
import {
  isDatabaseConnectionLoss,
  isRetryableDatabaseTransportFailure,
  type Database,
} from "@opengeni/db";
import type {
  OrchestratorNotification,
  OrchestratorNotificationSource,
} from "../wake/notifications";
import {
  createOrchestratorActivityExecution,
  runInOrchestratorActivityContext,
  type OrchestratorActivityExecution,
  type OrchestratorNamedActivity,
} from "../activity-context";
import { defaultOrchestratorOwner } from "./coordinator";
import { encodeActivityFailure } from "../failure-codec";
import { answerWithin, NoDatabaseAnswerError, settleWithin } from "./deadline";
import {
  countOrchestratorEvent,
  observeOrchestratorStage,
  type OrchestratorObservability,
} from "../metrics";
import type { TurnDispatchStart } from "./host";

/**
 * Admission for one more turn. `MemoryAwareTurnSlotSupplier` (concurrency.ts)
 * satisfies it directly; the resource-based profile, which has no admission
 * object, uses a fixed ceiling.
 */
export type TurnAdmissionPort = {
  tryReserveSlot(ctx: object): unknown;
  markSlotUsed(ctx: { permit: unknown; slotInfo?: unknown }): void;
  releaseSlot(ctx: { permit: unknown; slotInfo?: unknown }): void;
};

export function fixedTurnAdmission(maximumTurns: number): TurnAdmissionPort {
  let reserved = 0;
  const permits = new Set<object>();
  return {
    tryReserveSlot: () => {
      if (reserved >= maximumTurns) return null;
      reserved += 1;
      const permit = {};
      permits.add(permit);
      return permit;
    },
    markSlotUsed: () => undefined,
    releaseSlot: ({ permit }) => {
      if (permits.delete(permit as object)) reserved -= 1;
    },
  };
}

export type PostgresTurnRunnerOptions = {
  db: Database;
  /** Turn queue (`<base>-turns`). */
  taskQueue: string;
  /** The turn worker's activity object, which has the turn activity. */
  activities: object;
  /** The turn activity (in `activities`) and the session workflow it runs for. */
  turn: OrchestratorNamedActivity;
  admission: TurnAdmissionPort;
  notifications?: OrchestratorNotificationSource;
  observability?: OrchestratorObservability;
  owner?: string;
  /** Turn lease TTL: a turn not renewed for this long is reported lost by the sweeper. */
  leaseMs?: number;
  renewEveryMs?: number;
  /** After a failed renewal, retry this often until one succeeds. */
  renewRetryMs?: number;
  pollMs?: number;
  /** No heartbeat for this long and the turn is lost (Temporal heartbeatTimeout). */
  heartbeatTimeoutMs?: number;
  /** Grace for running turns at shutdown before they are cancelled with WORKER_SHUTDOWN. */
  shutdownGraceMs?: number;
  /** After the grace, how long cancelled turns get to checkpoint. */
  shutdownForceMs?: number;
  /**
   * Upper bound of the random delay before a queued-turn hint triggers a
   * pickup: every turn worker of the queue hears it, and the delay lets one
   * usually take the turn while the others' pickups, one per delay, find
   * nothing or take several turns at once. 0 picks up at once.
   */
  hintPickupJitterMs?: number;
};

// Local deadlines use the monotonic clock (performance.now()), so a wall
// clock step neither extends a lease nor ends a healthy one.
type RunningTurn = {
  row: OrchestratorTurnDispatchRow;
  execution: OrchestratorActivityExecution;
  /** Until when the lease is known to hold (the last successful renewal's request plus the lease). */
  leaseValidUntilMs: number;
  lastHeartbeatAtMs: number;
  heartbeatDetails: unknown;
  heartbeatSinceRenewal: boolean;
  lost: boolean;
  done: Promise<void>;
};

const TURN_RUNNER_DEFAULTS = {
  leaseMs: 60_000,
  renewEveryMs: 10_000,
  renewRetryMs: 1_000,
  pollMs: 1_000,
  heartbeatTimeoutMs: 120_000,
  shutdownGraceMs: 90_000,
  shutdownForceMs: 30_000,
  hintPickupJitterMs: 8,
} as const;

/** Turns one pickup statement takes at most (bounded by free slots). */
const TURN_PICKUP_BATCH_MAX = 32;

/** Renewal cadence for a lease: 10 s, or a third of a shorter lease. */
export function defaultTurnRenewEveryMs(leaseMs: number): number {
  return Math.min(TURN_RUNNER_DEFAULTS.renewEveryMs, Math.floor(leaseMs / 3));
}

/**
 * Takes queued turns from `orchestrator_turn_dispatches` while admission
 * allows another one and runs `runAgentTurn` in a Temporal-shaped activity
 * Context. One instance per turn process.
 */
export class PostgresTurnRunner {
  readonly owner: string;
  private readonly running = new Map<string, RunningTurn>();
  private readonly options: Required<
    Pick<
      PostgresTurnRunnerOptions,
      | "leaseMs"
      | "renewEveryMs"
      | "renewRetryMs"
      | "pollMs"
      | "heartbeatTimeoutMs"
      | "shutdownGraceMs"
      | "shutdownForceMs"
      | "hintPickupJitterMs"
    >
  >;
  private readonly timers: Array<ReturnType<typeof setInterval>> = [];
  private unsubscribe: (() => void) | undefined;
  private picking: Promise<void> | null = null;
  private renewing: Promise<void> | null = null;
  private renewRetry: ReturnType<typeof setTimeout> | undefined;
  private pickAgain = false;
  /** A hint-triggered pickup waiting out its random delay. */
  private hintPickupTimer: ReturnType<typeof setTimeout> | undefined;
  /** That delay's bound: doubled (up to 4x) while hint pickups find nothing. */
  private hintPickupDelayMs = 0;
  /**
   * The last pickup pass stopped because admission had no slot. A queued-turn
   * hint is then skipped: a finishing turn and the poll pick up again.
   */
  private admissionFull = false;
  private started = false;
  private stopping = false;
  private shutdownPromise?: Promise<void>;
  private cancelling = false;
  private stopped = false;
  private lastError: { atMs: number; message: string } | null = null;
  /** The last pickup got no answer: unready until one answers, or no slot is left to ask for. */
  private pickupUnanswered: string | null = null;

  constructor(private readonly config: PostgresTurnRunnerOptions) {
    this.owner = config.owner ?? defaultOrchestratorOwner("turn");
    const leaseMs = config.leaseMs ?? TURN_RUNNER_DEFAULTS.leaseMs;
    this.options = {
      leaseMs,
      // The default cadence keeps at least three renewals per lease, so every
      // lease the settings allow (OPENGENI_ORCHESTRATOR_TURN_LEASE_MS from
      // 15 s) starts; the fixed 10 s cadence refused leases up to 20 s.
      renewEveryMs: config.renewEveryMs ?? defaultTurnRenewEveryMs(leaseMs),
      renewRetryMs: config.renewRetryMs ?? TURN_RUNNER_DEFAULTS.renewRetryMs,
      pollMs: config.pollMs ?? TURN_RUNNER_DEFAULTS.pollMs,
      heartbeatTimeoutMs: config.heartbeatTimeoutMs ?? TURN_RUNNER_DEFAULTS.heartbeatTimeoutMs,
      shutdownGraceMs: config.shutdownGraceMs ?? TURN_RUNNER_DEFAULTS.shutdownGraceMs,
      shutdownForceMs: config.shutdownForceMs ?? TURN_RUNNER_DEFAULTS.shutdownForceMs,
      hintPickupJitterMs: config.hintPickupJitterMs ?? TURN_RUNNER_DEFAULTS.hintPickupJitterMs,
    };
    if (this.options.renewEveryMs * 2 >= this.options.leaseMs) {
      throw new Error("turn lease must outlive at least two renewals");
    }
    countOrchestratorEvent(config.observability, "lost_dispatch", 0);
  }

  get runningTurns(): number {
    return this.running.size;
  }

  /** Do not declare the drain complete with a claim still in flight. */
  get pendingPickup(): boolean {
    return this.picking !== null;
  }

  health(): { ok: boolean; runningTurns: number; lastError?: string } {
    const recentError =
      this.lastError && Date.now() - this.lastError.atMs < this.options.leaseMs
        ? this.lastError.message
        : (this.pickupUnanswered ?? undefined);
    return {
      ok: this.started && !this.stopping && recentError === undefined,
      runningTurns: this.running.size,
      ...(recentError ? { lastError: recentError } : {}),
    };
  }

  start(): void {
    if (this.started || this.stopping) return;
    this.started = true;
    this.unsubscribe = this.config.notifications?.subscribe((event) => this.onNotification(event));
    const every = (ms: number, fn: () => void) => {
      const timer = setInterval(fn, ms);
      timer.unref?.();
      this.timers.push(timer);
    };
    // The pickup poll drifts by up to ±20% per period: runners polling one
    // queue at a fixed interval keep a fixed phase, and without LISTEN the
    // first poll after each dispatch would take every queued turn.
    const slot = this.timers.length;
    const armPoll = () => {
      const timer = setTimeout(
        () => {
          this.kick();
          if (!this.stopping) armPoll();
        },
        this.options.pollMs * (0.8 + 0.4 * Math.random()),
      );
      timer.unref?.();
      this.timers[slot] = timer;
    };
    armPoll();
    every(this.options.renewEveryMs, () => void this.renew());
    // On their own timer: a renewal that hangs (packets dropped, no reset)
    // must not hold back the lease and heartbeat deadlines.
    every(this.options.renewRetryMs, () => this.checkDeadlines());
    this.kick();
  }

  /**
   * Stop taking turns; let running ones finish within the grace, then cancel
   * them with WORKER_SHUTDOWN (a turn checkpoints as recoverable) and wait for
   * them to settle. A turn that never settles keeps its lease until it
   * expires, and the sweeper then reports it lost.
   */
  shutdown(): Promise<void> {
    return (this.shutdownPromise ??= this.drain());
  }

  private async drain(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.hintPickupTimer);
    // Pickup, checkpoint and hint flush share one clock. A hung pickup must
    // never postpone cancellation beyond the host's checkpoint window.
    const deadline =
      performance.now() + this.options.shutdownGraceMs + this.options.shutdownForceMs;
    const remaining = () => Math.max(0, deadline - performance.now());
    const settled = async () => {
      await this.picking;
      await Promise.allSettled([...this.running.values()].map((turn) => turn.done));
    };
    const joined = settled();
    await settleWithin(joined, this.options.shutdownGraceMs);
    this.cancelling = true;
    for (const turn of this.running.values()) turn.execution.cancel("WORKER_SHUTDOWN");
    await settleWithin(joined, remaining());
    this.stopped = true;
    for (const timer of this.timers) clearInterval(timer);
    clearTimeout(this.renewRetry);
    if (remaining() > 0)
      await settleWithin(
        flushOrchestratorHints(this.config.db),
        Math.min(remaining(), this.renewTimeoutMs()),
      );
    // Last: cancel notifications must reach turns until they settle.
    this.unsubscribe?.();
  }

  /** Ask the runner to stop taking turns (activity-requested drain). */
  requestDrain(): void {
    void this.shutdown();
  }

  private recordError(message: string, error: unknown): void {
    // The detail goes into the message: plain logs print only the message.
    const text = `${message}: ${describeOrchestratorError(error)}`;
    this.lastError = { atMs: Date.now(), message: text };
    this.config.observability?.warn?.(text, { surface: "postgres_orchestrator" });
  }

  private onNotification(event: OrchestratorNotification): void {
    if (event.type === "connected") {
      this.kick();
      void this.renew();
      return;
    }
    if (event.type !== "notification") return;
    if (event.channel === ORCHESTRATOR_CANCEL_CHANNEL && event.id) {
      const turn = this.running.get(event.id);
      if (turn) void this.confirmCancel(turn);
      return;
    }
    if (
      event.channel === ORCHESTRATOR_DISPATCH_CHANNEL &&
      event.state === "queued" &&
      event.taskQueue === this.config.taskQueue &&
      !this.admissionFull
    ) {
      this.pickupAfterHint();
    }
  }

  private pickupAfterHint(): void {
    if (this.stopping || this.hintPickupTimer) return;
    const jitter = this.options.hintPickupJitterMs;
    if (jitter <= 0) {
      this.kick();
      return;
    }
    const bound = Math.max(jitter, this.hintPickupDelayMs);
    this.hintPickupTimer = setTimeout(() => {
      this.hintPickupTimer = undefined;
      this.kick({ fromHint: true });
    }, bound * Math.random());
    this.hintPickupTimer.unref?.();
  }

  private hintPickupFound(found: boolean): void {
    const jitter = this.options.hintPickupJitterMs;
    this.hintPickupDelayMs = found
      ? jitter
      : Math.min(4 * jitter, Math.max(jitter, this.hintPickupDelayMs) * 2);
  }

  /**
   * A NOTIFY is only a hint: any role that can connect to the database can
   * send one. Cancel only a turn whose dispatch row asks for it, as the lease
   * renewal does.
   */
  private async confirmCancel(turn: RunningTurn): Promise<void> {
    try {
      const row = await readOrchestratorTurnDispatch(this.config.db, turn.row.id);
      if (row?.cancelRequested) turn.execution.cancel("CANCELLED");
    } catch (error) {
      this.recordError("Postgres turn cancel check failed", error);
    }
  }

  kick(options?: { fromHint?: boolean }): void {
    if (this.stopping || !this.started) return;
    if (this.picking) {
      this.pickAgain = true;
      return;
    }
    this.picking = (async () => {
      // Yield first: a body that ends synchronously would run its `finally`
      // before this promise is stored and leave the single-flight flag set.
      await Promise.resolve();
      let fromHint = options?.fromHint === true;
      try {
        do {
          this.pickAgain = false;
          // Start with one slot and double while pickups come back full (a
          // burst), up to TURN_PICKUP_BATCH_MAX: an idle poll reserves and
          // returns one permit, a burst is taken in few statements.
          let batch = 1;
          for (;;) {
            if (this.stopping) return;
            // Reserve that many free slots and take as many queued turns in
            // one statement; unused permits go back at once.
            const permits: unknown[] = [];
            while (permits.length < batch) {
              const permit = this.config.admission.tryReserveSlot({});
              if (!permit) break;
              permits.push(permit);
            }
            this.admissionFull = permits.length === 0;
            if (permits.length === 0) {
              this.pickupUnanswered = null;
              break;
            }
            let rows: OrchestratorTurnDispatchRow[] = [];
            const requestedAtMs = performance.now();
            try {
              // Without a deadline, one lost reply would end all pickups and
              // keep the reserved slots. After a lease the answer is useless.
              rows = await answerWithin(
                pickupOrchestratorTurnDispatches(this.config.db, {
                  taskQueue: this.config.taskQueue,
                  owner: this.owner,
                  leaseMs: this.options.leaseMs,
                  limit: permits.length,
                }),
                this.options.leaseMs,
                (late) => this.returnLatePickup(late),
              );
              this.pickupUnanswered = null;
              if (this.cancelling) {
                // The broadcast already ran. Never start, even if returning
                // these claims fails: the ordinary lease sweep is the fallback.
                const ids = rows.map((row) => row.id);
                rows = [];
                await releaseUnstartedDispatches(this.config.db, this.owner, ids);
                return;
              }
            } finally {
              for (const permit of permits.slice(rows.length)) {
                this.config.admission.releaseSlot({ permit });
              }
            }
            if (fromHint) {
              this.hintPickupFound(rows.length > 0);
              fromHint = false;
            }
            rows.forEach((row, index) =>
              this.startTurn(row, permits[index], requestedAtMs + this.options.leaseMs),
            );
            if (rows.length < permits.length) break;
            batch = Math.min(TURN_PICKUP_BATCH_MAX, batch * 2);
          }
        } while (this.pickAgain && !this.stopping);
      } catch (error) {
        this.recordError("Postgres turn pickup failed", error);
        if (error instanceof NoDatabaseAnswerError)
          this.pickupUnanswered = this.lastError?.message ?? error.message;
      } finally {
        this.picking = null;
      }
    })();
  }

  /** A pickup answered after its deadline: its permits are gone, so its turns are not started here. */
  private returnLatePickup(rows: OrchestratorTurnDispatchRow[]): void {
    releaseUnstartedDispatches(
      this.config.db,
      this.owner,
      rows.map((row) => row.id),
    ).catch((error: unknown) => {
      this.recordError("Postgres turn pickup could not be returned", error);
    });
  }

  private startTurn(
    row: OrchestratorTurnDispatchRow,
    permit: unknown,
    leaseValidUntilMs: number,
  ): void {
    if (row.startedAtMs !== null) {
      observeOrchestratorStage(
        this.config.observability,
        "dispatch_to_start",
        row.startedAtMs - row.queuedAtMs,
      );
    }
    const start = row.input as TurnDispatchStart;
    const turn: RunningTurn = {
      row,
      leaseValidUntilMs,
      lastHeartbeatAtMs: performance.now(),
      heartbeatDetails: undefined,
      heartbeatSinceRenewal: false,
      lost: false,
      done: Promise.resolve(),
      execution: undefined as never,
    };
    turn.execution = createOrchestratorActivityExecution(
      {
        activityId: row.id,
        activityType: this.config.turn.activityType,
        taskQueue: row.taskQueue,
        workflowId: row.workflowId,
        workflowRunId: row.workflowRunId,
        workflowType: this.config.turn.workflowType,
        attempt: 1,
        heartbeatTimeoutMs: this.options.heartbeatTimeoutMs,
        startToCloseTimeoutMs: 30 * 24 * 60 * 60_000,
        heartbeatDetails: row.heartbeatDetails ?? undefined,
      },
      {
        heartbeat: (details) => {
          turn.lastHeartbeatAtMs = performance.now();
          turn.heartbeatSinceRenewal = true;
          if (details !== undefined) turn.heartbeatDetails = details;
        },
      },
    );
    this.running.set(row.id, turn);
    const activityType = this.config.turn.activityType;
    const slot = { permit, slotInfo: { activityType } };
    this.config.admission.markSlotUsed(slot);
    const runTurn = (this.config.activities as Record<string, unknown>)[activityType] as
      | ((input: unknown) => Promise<unknown>)
      | undefined;
    turn.done = (async () => {
      let state: "completed" | "failed" | "cancelled" = "completed";
      let result: unknown;
      let failure: unknown;
      try {
        if (!runTurn) throw new Error(`${activityType} is not registered on this worker`);
        result = await runInOrchestratorActivityContext(turn.execution, () => runTurn(start.turn));
      } catch (error) {
        const encoded = encodeActivityFailure(error, {
          cancelRequested: turn.execution.cancelReason() !== undefined,
        });
        state = encoded.kind === "cancelled" ? "cancelled" : "failed";
        failure = encoded;
      }
      try {
        const settled = await this.completeTurn(turn, {
          state,
          ...(state === "completed" ? { result: result ?? null } : { failure }),
        });
        if (settled?.cancelRequestedAtMs !== null && settled?.cancelRequestedAtMs !== undefined) {
          observeOrchestratorStage(
            this.config.observability,
            "cancel_to_stop",
            settled.finishedAtMs - settled.cancelRequestedAtMs,
          );
        }
      } catch (error) {
        // The lease expires and the sweeper reports the turn lost, so the
        // session recovers it as after a worker death.
        this.recordError("Postgres turn completion failed", error);
      } finally {
        this.running.delete(row.id);
        this.config.admission.releaseSlot(slot);
        this.admissionFull = false;
        this.kick();
      }
    })();
  }

  /**
   * Record how a turn ended. A lost connection must not turn a finished turn
   * into a lost one, so the write is repeated while the lease lasts; it is
   * fenced on the running row and its owner, so a repeat after a commit whose
   * reply was lost changes nothing. Null when the turn is no longer ours.
   */
  private async completeTurn(
    turn: RunningTurn,
    outcome: { state: "completed" | "failed" | "cancelled"; result?: unknown; failure?: unknown },
  ): Promise<Awaited<ReturnType<typeof completeOrchestratorTurnDispatch>>> {
    while (!turn.lost) {
      // The activity is over, so nothing else heartbeats while its outcome waits.
      turn.lastHeartbeatAtMs = performance.now();
      turn.heartbeatSinceRenewal = true;
      const answer = await settleWithin(
        completeOrchestratorTurnDispatch(this.config.db, {
          id: turn.row.id,
          sessionId: turn.row.sessionId,
          owner: this.owner,
          ...outcome,
        }).then(
          (settled) => ({ settled }),
          (error: unknown) => ({ error }),
        ),
        this.renewTimeoutMs(),
        () => ({ error: null }),
      );
      if ("settled" in answer) return answer.settled;
      const error = answer.error ?? new Error(`no answer within ${this.renewTimeoutMs()} ms`);
      const connectionLost =
        answer.error === null ||
        isDatabaseConnectionLoss(error) ||
        isRetryableDatabaseTransportFailure(error);
      // Once stopped, no timer ends the lease any more: leave it to the sweeper.
      if (!connectionLost || this.stopped) throw error;
      this.recordError("Postgres turn completion failed; retrying", error);
      await new Promise((resolve) => setTimeout(resolve, this.options.renewRetryMs));
    }
    return null;
  }

  /** Single-flight lease renewal; a failure retries every `renewRetryMs` until one succeeds. */
  private renew(): Promise<void> {
    if (this.renewing) return this.renewing;
    const run = this.renewOnce().finally(() => {
      this.renewing = null;
    });
    this.renewing = run;
    return run;
  }

  private scheduleRenewRetry(): void {
    if (this.stopped || this.renewRetry || this.running.size === 0) return;
    this.renewRetry = setTimeout(() => {
      this.renewRetry = undefined;
      void this.renew();
    }, this.options.renewRetryMs);
    this.renewRetry.unref?.();
  }

  /** A renewal that takes longer than half a lease counts as failed. */
  private renewTimeoutMs(): number {
    return Math.floor(this.options.leaseMs / 2);
  }

  /** Stop turns whose lease or heartbeat deadline passed (every `renewRetryMs`). */
  private checkDeadlines(): void {
    const now = performance.now();
    for (const turn of this.running.values()) {
      if (turn.lost) continue;
      // Renewals kept failing for a lease past the last one confirmed. A
      // worker cut off alone is declared lost about one lease after its last
      // renewal and the session runs the turn again, so stop it here: the two
      // runs overlap for at most a lease. A database outage alone does not
      // end the turn earlier: the sweeper declares no turn lost until its own
      // process reached the database for a whole lease, and this worker renews
      // within a retry once it is back, so failovers shorter than about two
      // leases keep the turn.
      if (now >= turn.leaseValidUntilMs + this.options.leaseMs) {
        turn.lost = true;
        turn.execution.cancel("TIMED_OUT");
        countOrchestratorEvent(this.config.observability, "turn_lease_expired");
        continue;
      }
      // Temporal's heartbeat timeout: a turn that stopped heartbeating is
      // reported lost (TimeoutFailure HEARTBEAT) and cancelled here.
      if (now - turn.lastHeartbeatAtMs > this.options.heartbeatTimeoutMs) {
        turn.lost = true;
        void settleWithin(
          completeOrchestratorTurnDispatch(this.config.db, {
            id: turn.row.id,
            sessionId: turn.row.sessionId,
            owner: this.owner,
            state: "lost",
          })
            .then((settled) => {
              if (settled) countOrchestratorEvent(this.config.observability, "lost_dispatch");
            })
            .catch((error: unknown) => {
              this.recordError("Postgres turn heartbeat-timeout report failed", error);
            }),
          this.renewTimeoutMs(),
        ).finally(() => turn.execution.cancel("TIMED_OUT"));
      }
    }
  }

  private async renewOnce(): Promise<void> {
    this.checkDeadlines();
    const live = [...this.running.values()].filter((turn) => !turn.lost);
    if (live.length === 0) return;
    const heartbeated = new Set(live.filter((turn) => turn.heartbeatSinceRenewal));
    const requestedAtMs = performance.now();
    try {
      const renewal = renewOrchestratorTurnDispatchLeases(this.config.db, {
        owner: this.owner,
        leaseMs: this.options.leaseMs,
        dispatches: live.map((turn) => {
          const heartbeat = turn.heartbeatSinceRenewal;
          turn.heartbeatSinceRenewal = false;
          return {
            id: turn.row.id,
            heartbeat,
            ...(turn.heartbeatDetails !== undefined
              ? { heartbeatDetails: turn.heartbeatDetails }
              : {}),
          };
        }),
      });
      const held = await answerWithin(renewal, this.renewTimeoutMs());
      const byId = new Map(held.map((row) => [row.id, row]));
      for (const turn of live) {
        const row = byId.get(turn.row.id);
        if (!row) {
          // Declared lost by the sweeper: Temporal's NOT_FOUND heartbeat.
          turn.lost = true;
          turn.execution.cancel("TIMED_OUT");
        } else {
          turn.leaseValidUntilMs = Math.max(
            turn.leaseValidUntilMs,
            requestedAtMs + this.options.leaseMs,
          );
          if (row.cancelRequested) turn.execution.cancel("CANCELLED");
        }
      }
    } catch (error) {
      // Keep the heartbeats for the retry, and retry soon: after an outage
      // the sweeper gives runners a full lease to renew (see the coordinator).
      for (const turn of heartbeated) turn.heartbeatSinceRenewal = true;
      countOrchestratorEvent(this.config.observability, "turn_renew_error");
      this.recordError("Postgres turn lease renewal failed", error);
      this.scheduleRenewRetry();
    }
  }
}
