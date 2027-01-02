import { randomUUID } from "node:crypto";
import { TemporalFailure } from "@temporalio/workflow";
import { hostname } from "node:os";
import { flushOrchestratorHints } from "../wake/hints";
import {
  describeOrchestratorError,
  abandonOrchestratorSessionLease,
  claimDueOrchestratorSessionsAndNext,
  findUnprocessedOrchestratorTurnDispatch,
  insertOrchestratorTurnDispatch,
  listIdleOrchestratorSessions,
  markOrchestratorTurnDispatchProcessed,
  ORCHESTRATOR_DISPATCH_CHANNEL,
  ORCHESTRATOR_WAKE_CHANNEL,
  ORCHESTRATOR_WAKE_OUTBOX_CHANNEL,
  orchestratorCoordinatorStatus,
  orchestratorSessionFenceHolds,
  readOrchestratorSession,
  readOrchestratorTurnDispatches,
  releaseOrchestratorSession,
  removeIdleOrchestratorSessions,
  removeOrchestratorQuiescenceProof,
  renewOrchestratorSessionLeases,
  requestOrchestratorTurnCancel,
  sameOrchestratorCounters,
  sweepOrchestratorTurnDispatches,
  type OrchestratorSessionRow,
  type OrchestratorTurnDispatchRow,
} from "../sql/sessions";
import { definitivelyDeletedSessions, sessionWorkflowWakesDue, type Database } from "@opengeni/db";
import type {
  OrchestratorNotification,
  OrchestratorNotificationSource,
} from "../wake/notifications";
import {
  ActivityAttemptGate,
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
} from "../failure-codec";
import type { OrchestratorNamedActivity } from "../activity-context";
import { DatabaseClock } from "./database-clock";
import { answerWithin, NoDatabaseAnswerError, settleWithin } from "./deadline";
import type {
  AttachedTurn,
  SessionLoopHost,
  TurnDispatchStart,
  TurnOutcome,
  WaitOptions,
} from "./host";
import {
  countOrchestratorEvent,
  observeOrchestratorStage,
  orchestratorLogMessage,
  ORCHESTRATOR_LISTEN_CONNECTED_METRIC,
  ORCHESTRATOR_PARKED_SESSIONS_METRIC,
  ORCHESTRATOR_PURGE_BACKLOG_METRIC,
  type OrchestratorEvent,
  type OrchestratorObservability,
} from "../metrics";

type ActivityRecord = Record<string, (...args: never[]) => Promise<unknown>>;

export type PostgresSessionCoordinatorOptions = {
  db: Database;
  /** Control queue (the Temporal base task queue name). */
  taskQueue: string;
  /** Turn queue; defaults to `<taskQueue>-turns`. */
  turnTaskQueue?: string;
  /** The session workflow each claimed session runs (the worker's `runSessionLoop`). */
  workflow(host: SessionLoopHost): Promise<void>;
  /** The control activities (the same object a Temporal control worker registers). */
  activities: object;
  notifications?: OrchestratorNotificationSource;
  observability?: OrchestratorObservability;
  owner?: string;
  /** Concurrent session loops this process runs. */
  maxConcurrentLoops?: number;
  /** Session peeks this process runs at once; the others wait their turn (see `ActivityAttemptGate`). */
  maxConcurrentPeeks?: number;
  /** Session lease TTL. */
  leaseMs?: number;
  renewEveryMs?: number;
  /** After a failed renewal, retry this often until one succeeds. */
  renewRetryMs?: number;
  /**
   * The turn lease TTL the turn runners use. The sweeper declares a turn lost
   * only after this process had healthy database access for this long, so
   * after an outage runners get a full lease to renew first.
   */
  turnLeaseMs?: number;
  claimPollMs?: number;
  dispatchPollMs?: number;
  /** Waits longer than this release the lease with a durable timer. */
  parkAfterMs?: number;
  /**
   * A loop whose turn ran this long parks until the turn settles (or a
   * signal arrives), so running turns do not hold loop slots; 0 never parks.
   */
  parkTurnAfterMs?: number;
  /**
   * Safety-net `next_wake_at` of a loop parked while its turn runs. The
   * turn's settlement wakes the session durably, so this only covers a lost
   * wake. Default: the 2-minute turn heartbeat timeout plus three turn
   * leases (5 minutes with the 60 s default lease).
   */
  parkedTurnRecheckMs?: number;
  /** How long a session may sit idle before retention checks whether it still exists. */
  retentionIdleMs?: number;
  /** Cadence of the retention pass and the liveness/claim-lag report. */
  statusEveryMs?: number;
  sweepEveryMs?: number;
  /** Processed turn dispatches are removed this long after their outcome was processed. */
  dispatchRetentionMs?: number;
  /**
   * Deliver the workflow-wake outbox from this process: the activity (in
   * `activities`) and the workflow identity it runs under.
   */
  wakeOutbox?: OrchestratorNamedActivity & { workflowId: string };
  /**
   * Upper bound of the random delay before a wake hint triggers a claim
   * (plus up to the same again in proportion to this process's loop load).
   * Every control worker hears every hint; the delay lets one usually claim
   * the session while the others' claims, coalesced over the delay, find
   * nothing or cover several hints. 0 claims at once.
   */
  hintClaimJitterMs?: number;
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

const ORCHESTRATOR_DUE_SESSIONS_METRIC = "opengeni_orchestrator_due_sessions";
const ORCHESTRATOR_OLDEST_DUE_METRIC = "opengeni_orchestrator_oldest_due_seconds";
const ORCHESTRATOR_ACTIVE_LOOPS_METRIC = "opengeni_orchestrator_active_loops";

/** The turn heartbeat timeout (Temporal's and the turn runner's default). */
const TURN_HEARTBEAT_TIMEOUT_MS = 2 * 60_000;

/**
 * The parked-turn safety net derived from the turn lease: a turn that stops
 * heartbeating fails after the heartbeat timeout, a dead worker's turn is
 * declared lost one lease after its last renewal plus up to one lease of
 * post-outage health gate, and one more lease of slack.
 */
function defaultParkedTurnRecheckMs(turnLeaseMs: number): number {
  return TURN_HEARTBEAT_TIMEOUT_MS + 3 * turnLeaseMs;
}

/**
 * A process's wake claims (a parked timer fell due) are at least this far
 * apart, plus its own jitter of up to half that, so timers falling due
 * close together share one claim and processes do not claim at once.
 */
const WAKE_CLAIM_GAP_MS = 50;
/** The gap doubles up to this while its wake claims find nothing (another process took the rows). */
const WAKE_CLAIM_GAP_MAX_MS = 400;

/** Idle rows the retention pass checks per page, and pages per pass. */
const RETENTION_PAGE_SIZE = 100;
const RETENTION_PAGES_PER_PASS = 10;

export const ORCHESTRATOR_DEFAULTS = {
  maxConcurrentLoops: 512,
  // Well under a worker's database pool, which the other activities share. A
  // peek takes milliseconds, so this only shows when the database is slow.
  maxConcurrentPeeks: 4,
  leaseMs: 30_000,
  renewEveryMs: 10_000,
  renewRetryMs: 1_000,
  turnLeaseMs: 60_000,
  claimPollMs: 1_000,
  dispatchPollMs: 2_000,
  parkAfterMs: 60_000,
  parkTurnAfterMs: 2_000,
  sweepEveryMs: 5_000,
  retentionIdleMs: 60 * 60_000,
  statusEveryMs: 15_000,
  dispatchRetentionMs: 3 * 60 * 60_000,
  hintClaimJitterMs: 8,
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
  /**
   * Local bound of the lease on the monotonic clock (performance.now()):
   * when the last successful claim or renewal was requested, plus the lease. Past it another process may own the
   * session, so the loop stops before acting again.
   */
  leaseValidUntilMs: number;
  /**
   * The turn whose park compare-and-set is in flight. Its outcome is held
   * back until the result is known: a park that succeeded must not let this
   * loop act on the outcome (the next claim processes it).
   */
  parkingTurn: string | null;
  /** The dispatch this loop just inserted (still queued: no read needed). */
  freshDispatch: string | null;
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
      keyof typeof ORCHESTRATOR_DEFAULTS | "parkedTurnRecheckMs"
    >
  >;
  private readonly loops = new Map<string, LoopState>();
  private readonly peeks: ActivityAttemptGate;
  private readonly watched = new Map<string, Array<(row: OrchestratorTurnDispatchRow) => void>>();
  private readonly timers: Array<ReturnType<typeof setInterval>> = [];
  /** Renews the leases; outlives the other timers until every loop ended. */
  private renewTimer: ReturnType<typeof setInterval> | undefined;
  private readonly lifetime = new AbortController();
  private unsubscribe: (() => void) | undefined;
  private claiming: Promise<void> | null = null;
  private claimAgain = false;
  /** A claim or hint was skipped for lack of free loop slots: claim when one frees. */
  private claimSkippedAtCapacity = false;
  /** A hint-triggered claim waiting out its random delay. */
  private hintClaimTimer: ReturnType<typeof setTimeout> | undefined;
  /** The one local timer for the earliest parked wake-up before the next poll. */
  private wakeTimer: ReturnType<typeof setTimeout> | undefined;
  /** When it fires (monotonic clock). */
  private wakeAtMs = Number.POSITIVE_INFINITY;
  /** When the last claim statement started (monotonic clock). */
  private lastClaimAtMs = Number.NEGATIVE_INFINITY;
  /** The current gap between wake claims (WAKE_CLAIM_GAP_MS, doubled while they find nothing). */
  private wakeClaimGapMs = WAKE_CLAIM_GAP_MS;
  /** This process's offset on every wake claim. */
  private readonly wakeClaimJitterMs = (Math.random() * WAKE_CLAIM_GAP_MS) / 2;
  /**
   * The current bound of that delay: doubled (up to four times the base)
   * while hint-triggered claims find nothing (another worker won), reset when
   * one finds work. Losers then cover more hints per claim; winners stay fast.
   */
  private hintClaimDelayMs = 0;
  /** The next claim also looks for expired leases (crashed owners). */
  private expiredScanDue = true;
  private outboxRunning: Promise<void> | null = null;
  private outboxAgain = false;
  /** For the stuck-work checker: when the running outbox pass began, and the last good pass. */
  private outboxPassStartedAtMs: number | null = null;
  private outboxSucceededAtMs: number | null = null;
  private started = false;
  private stopping = false;
  private lastError: { atMs: number; message: string } | null = null;
  /** The last claim got no answer: unready until one answers again. */
  private claimUnanswered: string | null = null;
  /**
   * The database clock, from every claim, renewal and session read (each
   * returns its statement's now()). Loop time, park deadlines and the local
   * wake timer use it, because it judges when they are due.
   */
  private readonly dbClock = new DatabaseClock();
  private renewing: Promise<void> | null = null;
  private renewRetry: ReturnType<typeof setTimeout> | undefined;
  /**
   * Since when this process reached the database without a gap (see
   * `healthGapMs`). Declaring other processes' work dead (lost turns, expired
   * session leases) waits for a full lease of healthy access, so an outage
   * that hit everyone does not sweep the fleet at once.
   */
  private healthySinceMs: number | null = null;
  /** The last successful database call of this process. */
  private lastDbSuccessAtMs: number | null = null;
  private lastExpiredScanAtMs = 0;
  private reporting = false;
  private lastRetentionAtMs = 0;
  /** Where the retention pass continues: the last idle row it checked. */
  private retentionCursor: { updatedAtMs: number; sessionId: string } | null = null;
  /**
   * The last sweep left work behind, failed, or none ran yet. Only then does the
   * status report count the purge backlog: the count reads the rows past
   * retention (oldest first, up to its cap), which once a sweep keeps up is
   * under one purge batch.
   */
  private sweepBacklogged = true;

  constructor(private readonly config: PostgresSessionCoordinatorOptions) {
    this.db = config.db;
    this.taskQueue = config.taskQueue;
    this.turnTaskQueue = config.turnTaskQueue ?? `${config.taskQueue}-turns`;
    this.activities = config.activities as ActivityRecord;
    this.owner = config.owner ?? defaultOrchestratorOwner("control");
    // Each tuning option the caller set (not undefined) overrides its default.
    const tuned = Object.fromEntries(
      Object.entries(config).filter(
        ([key, value]) =>
          value !== undefined && (key in ORCHESTRATOR_DEFAULTS || key === "parkedTurnRecheckMs"),
      ),
    );
    this.options = {
      ...ORCHESTRATOR_DEFAULTS,
      parkedTurnRecheckMs: defaultParkedTurnRecheckMs(
        config.turnLeaseMs ?? ORCHESTRATOR_DEFAULTS.turnLeaseMs,
      ),
      ...tuned,
    };
    if (this.options.renewEveryMs * 2 >= this.options.leaseMs) {
      throw new Error("orchestrator lease must outlive at least two renewals");
    }
    this.peeks = new ActivityAttemptGate(this.options.maxConcurrentPeeks);
    countOrchestratorEvent(config.observability, "lost_dispatch", 0);
  }

  /** Sessions this process currently runs. */
  get activeLoops(): number {
    return this.loops.size;
  }

  /**
   * Readiness: started, not stopping, no claim left unanswered, and no
   * recent process-wide failure (claims, renewals, sweeps, the wake outbox). One session's failed run or
   * loop is logged and counted (`session_failed`) but does not make the
   * whole control worker unready.
   */
  health(): { ok: boolean; activeLoops: number; lastError?: string } {
    const recentError =
      this.lastError && Date.now() - this.lastError.atMs < this.options.leaseMs
        ? this.lastError.message
        : (this.claimUnanswered ?? undefined);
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
    // The claim poll drifts by up to ±20% per period. Control workers polling
    // one queue at a fixed interval keep a fixed phase, and without LISTEN
    // the first poll after each wake claims every due row, so one process
    // would take nearly all loops.
    const jittered = (ms: number, fn: () => void) => {
      const slot = this.timers.length;
      const arm = () => {
        const timer = setTimeout(
          () => {
            fn();
            if (!this.stopping) arm();
          },
          ms * (0.8 + 0.4 * Math.random()),
        );
        timer.unref?.();
        this.timers[slot] = timer;
      };
      arm();
    };
    jittered(this.options.claimPollMs, () => this.kickClaim({ expired: true }));
    this.renewTimer = setInterval(() => void this.renewLeases(), this.options.renewEveryMs);
    this.renewTimer.unref?.();
    every(this.options.dispatchPollMs, () => void this.pollDispatches([...this.watched.keys()]));
    every(this.options.sweepEveryMs, () => void this.sweep());
    every(this.options.statusEveryMs, () => void this.reportStatus());
    if (this.wakeOutboxActivity()) {
      every(this.options.wakeOutboxPollMs, () => void this.maybePumpWakeOutbox());
    }
    this.kickClaim();
    void this.reportStatus();
  }

  /** Stop claiming, end every loop at its next wait and hand its lease back. */
  async shutdown(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    for (const timer of this.timers) clearInterval(timer);
    clearTimeout(this.hintClaimTimer);
    clearTimeout(this.wakeTimer);
    // A claim in flight may still start loops: let it finish (it abandons
    // what it claims once stopping) before the loops are collected.
    await this.claiming?.catch(() => undefined);
    const loops = [...this.loops.values()];
    for (const loop of loops) this.stopLoop(loop, "shutdown");
    // A stopped loop still ends the activity it is running: its lease is
    // renewed until then, so no other process runs that step beside it.
    await Promise.allSettled(loops.map((loop) => loop.done));
    clearInterval(this.renewTimer);
    await this.renewing;
    clearTimeout(this.renewRetry);
    await this.outboxRunning?.catch(() => undefined);
    // Abandoned leases are due again: let other coordinators hear it now.
    await flushOrchestratorHints(this.db);
    this.unsubscribe?.();
    this.lifetime.abort("shutdown");
  }

  private dbHealthy(): void {
    const now = Date.now();
    // A gap without any successful call (an outage, a partition) restarts
    // the healthy period. A statement that fails for its own reason (a
    // timeout on one slow query) while the others succeed does not: other
    // processes' work is judged by whether this process can reach the
    // database, not by whether every statement it runs succeeds.
    if (this.lastDbSuccessAtMs === null || now - this.lastDbSuccessAtMs > this.healthGapMs()) {
      this.healthySinceMs = now;
    }
    this.lastDbSuccessAtMs = now;
  }

  private dbFailed(message: string, error: unknown, event: OrchestratorEvent = "read_error"): void {
    countOrchestratorEvent(this.config.observability, event);
    this.recordError(message, error);
  }

  /**
   * The longest silence between successful calls that still counts as
   * connected: the sweep (every `sweepEveryMs`) always queries, so a healthy
   * process succeeds at least that often.
   */
  private healthGapMs(): number {
    return Math.max(
      2 * this.options.sweepEveryMs,
      2 * this.options.claimPollMs,
      Math.min(this.options.leaseMs, this.options.turnLeaseMs) / 4,
    );
  }

  /** Connected to the database (no gap between successful calls) for at least `ms`. */
  private healthyFor(ms: number): boolean {
    const now = Date.now();
    return (
      this.healthySinceMs !== null &&
      this.lastDbSuccessAtMs !== null &&
      now - this.lastDbSuccessAtMs <= this.healthGapMs() &&
      now - this.healthySinceMs >= ms
    );
  }

  private recordError(message: string, error: unknown): void {
    // The detail goes into the message: plain logs print only the message.
    const text = `${message}: ${describeOrchestratorError(error)}`;
    this.lastError = { atMs: Date.now(), message: text };
    this.config.observability?.warn?.(text, { surface: "postgres_orchestrator" });
  }

  /** One session's failure: logged and counted, never readiness. */
  private recordSessionFailure(message: string, sessionId: string, error: unknown): void {
    countOrchestratorEvent(this.config.observability, "session_failed");
    this.config.observability?.warn?.(
      `${message} (session ${sessionId}): ${describeOrchestratorError(error)}`,
      { surface: "postgres_orchestrator" },
    );
  }

  private onNotification(event: OrchestratorNotification): void {
    if (event.type === "connected") {
      // Anything sent while not listening is picked up by the polls; claim
      // and re-read at once instead of waiting for them.
      this.kickClaim({ expired: true, now: true });
      void this.renewLeases();
      for (const loop of this.loops.values()) this.scheduleRefresh(loop);
      return;
    }
    if (event.type !== "notification") return;
    if (event.channel === ORCHESTRATOR_WAKE_CHANNEL && event.sessionId) {
      const loop = this.loops.get(event.sessionId);
      if (loop) this.scheduleRefresh(loop);
      // A loop elsewhere holds the session and re-reads it itself; a lease
      // whose owner died is taken over by the poll.
      else if (event.leased === true) return;
      else if (!event.taskQueue || event.taskQueue === this.taskQueue) this.claimAfterHint();
      return;
    }
    if (
      event.channel === ORCHESTRATOR_DISPATCH_CHANNEL &&
      event.id &&
      this.watched.has(event.id) &&
      // Queued and running are not outcomes: no re-read for them.
      event.state !== "queued" &&
      event.state !== "running"
    ) {
      void this.pollDispatches([event.id]);
      return;
    }
    if (event.channel === ORCHESTRATOR_WAKE_OUTBOX_CHANNEL) void this.pumpWakeOutbox();
  }

  // -------------------------------------------------------------------------
  // Claiming

  /**
   * A wake hint for a free session reaches every control worker. Claim after
   * a short random delay (longer the more loops this process runs) so one
   * worker usually takes the session and the others' claims, one per delay
   * however many hints arrive, find little or nothing. Polls stay the
   * correctness path: a lost or ignored hint only waits for them.
   */
  private claimAfterHint(): void {
    if (this.stopping || this.hintClaimTimer) return;
    const jitter = this.options.hintClaimJitterMs;
    if (jitter <= 0) {
      this.kickClaim();
      return;
    }
    if (this.loops.size >= this.options.maxConcurrentLoops) {
      this.claimSkippedAtCapacity = true;
      return;
    }
    const load = this.loops.size / this.options.maxConcurrentLoops;
    const bound = Math.max(jitter, this.hintClaimDelayMs);
    this.hintClaimTimer = setTimeout(
      () => {
        this.hintClaimTimer = undefined;
        this.kickClaim({ fromHint: true });
      },
      bound * Math.random() + jitter * load,
    );
    this.hintClaimTimer.unref?.();
  }

  private hintClaimFound(found: boolean): void {
    const jitter = this.options.hintClaimJitterMs;
    this.hintClaimDelayMs = found
      ? jitter
      : Math.min(4 * jitter, Math.max(jitter, this.hintClaimDelayMs) * 2);
  }

  /**
   * Claim due sessions. Wakes claim free rows only; the poll (and a fresh
   * LISTEN connection) also takes over leases a crashed owner left, a read
   * that visits every live loop of the queue.
   */
  kickClaim(options?: {
    expired?: boolean;
    now?: boolean;
    fromHint?: boolean;
    fromWake?: boolean;
  }): void {
    if (this.stopping || !this.started) return;
    if (options?.expired) this.expiredScanDue = true;
    if (options?.now) this.lastExpiredScanAtMs = 0;
    if (this.claiming) {
      this.claimAgain = true;
      return;
    }
    this.claiming = (async () => {
      // Yield first: a body that ends synchronously would run its `finally`
      // before this promise is stored and leave the single-flight flag set.
      await Promise.resolve();
      let fromHint = options?.fromHint === true;
      let fromWake = options?.fromWake === true;
      try {
        do {
          this.claimAgain = false;
          const free = this.options.maxConcurrentLoops - this.loops.size;
          this.claimSkippedAtCapacity = free <= 0;
          if (free <= 0) break;
          const limit = Math.min(free, 64);
          // Expired leases are looked for on the claim poll and after a LISTEN
          // reconnect, never on a wake (that read visits every live loop of
          // the queue), at most once per sweep interval, and only once this
          // process had healthy database access for a full lease.
          const takeoverExpired =
            this.expiredScanDue &&
            this.healthyFor(this.options.leaseMs) &&
            Date.now() - this.lastExpiredScanAtMs >= this.options.sweepEveryMs;
          if (takeoverExpired) {
            this.expiredScanDue = false;
            this.lastExpiredScanAtMs = Date.now();
          }
          // Local lease deadlines use the monotonic clock.
          const requestedAtMs = performance.now();
          this.lastClaimAtMs = requestedAtMs;
          // Without a deadline, one lost reply would end all claims of this
          // process. After a lease the answer is useless.
          const { rows, nowMs, nextDueInMs } = await answerWithin(
            claimDueOrchestratorSessionsAndNext(this.db, {
              taskQueue: this.taskQueue,
              owner: this.owner,
              leaseMs: this.options.leaseMs,
              limit,
              takeoverExpired,
              // Past the next (jittered, at most 1.2x) poll: later ones are seen by it.
              lookaheadMs: 2 * this.options.claimPollMs,
            }),
            this.options.leaseMs,
            (late) => {
              for (const row of late.rows) void this.abandonClaim(row);
            },
          );
          this.claimUnanswered = null;
          this.dbHealthy();
          this.dbClock.observe(nowMs, requestedAtMs);
          if (fromWake) {
            this.wakeClaimGapMs =
              rows.length > 0
                ? WAKE_CLAIM_GAP_MS
                : Math.min(WAKE_CLAIM_GAP_MAX_MS, 2 * this.wakeClaimGapMs);
            fromWake = false;
          }
          if (nextDueInMs !== null) this.armWake(nowMs + nextDueInMs);
          if (fromHint) {
            this.hintClaimFound(rows.length > 0);
            fromHint = false;
          }
          for (const row of rows) await this.startLoop(row, requestedAtMs + this.options.leaseMs);
          if (rows.length === limit) this.claimAgain = true;
        } while (this.claimAgain && !this.stopping);
      } catch (error) {
        this.dbFailed("Postgres orchestrator claim failed", error, "claim_error");
        if (error instanceof NoDatabaseAnswerError)
          this.claimUnanswered = this.lastError?.message ?? error.message;
      } finally {
        this.claiming = null;
      }
    })();
  }

  /**
   * Claim again when the earliest parked wake-up falls due, instead of at
   * the next claim poll (up to 1.2 s later). One timer per process: an
   * earlier deadline replaces it, a later one waits for the claim it kicks.
   * Coalesced: at least the wake-claim gap after the last claim, plus this
   * process's jitter, so dense timers cost about one claim each across
   * processes rather than one in every process.
   *
   * `dueAtMs` is on the database clock, not a delay: the statement that told
   * of it (a claim or a park) may have answered late, and time spent waiting
   * for that answer must not be added to the timer.
   */
  private armWake(dueAtMs: number): void {
    if (this.stopping) return;
    const nowMs = performance.now();
    // +1 ms: next_wake_at <= now() must hold when the claim runs.
    const atMs =
      Math.max(
        nowMs + 1 + Math.max(0, dueAtMs - this.dbNow()),
        this.lastClaimAtMs + this.wakeClaimGapMs,
      ) + this.wakeClaimJitterMs;
    if (this.wakeTimer !== undefined && atMs >= this.wakeAtMs) return;
    clearTimeout(this.wakeTimer);
    this.wakeAtMs = atMs;
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = undefined;
      this.wakeAtMs = Number.POSITIVE_INFINITY;
      this.kickClaim({ fromWake: true });
    }, atMs - nowMs);
    this.wakeTimer.unref?.();
  }

  /** Loop slots this process has free (the stuck-work checker skips a saturated queue). */
  freeLoopSlots(): number {
    return this.stopping ? 0 : this.options.maxConcurrentLoops - this.loops.size;
  }

  /** This process's workflow-wake outbox pump, for the stuck-work checker. */
  wakeOutboxPumpState(): {
    enabled: boolean;
    inFlightSinceMs: number | null;
    lastSucceededAtMs: number | null;
  } {
    return {
      enabled: this.started && !this.stopping && this.wakeOutboxActivity() !== undefined,
      inFlightSinceMs: this.outboxRunning ? this.outboxPassStartedAtMs : null,
      lastSucceededAtMs: this.outboxSucceededAtMs,
    };
  }

  /** Give a claimed session back without running it. */
  private async abandonClaim(row: OrchestratorSessionRow, delayMs?: number): Promise<void> {
    await abandonOrchestratorSessionLease(this.db, {
      sessionId: row.sessionId,
      epoch: row.epoch,
      owner: this.owner,
      ...(delayMs ? { delayMs } : {}),
    }).catch(() => undefined);
  }

  private async startLoop(
    row: OrchestratorSessionRow & { takeover?: boolean },
    leaseValidUntilMs: number,
  ): Promise<void> {
    // The claim pass waits for these calls, so they end with the lease.
    const leaseLeftMs = () => Math.max(0, leaseValidUntilMs - performance.now());
    const abandon = (delayMs?: number) =>
      settleWithin(this.abandonClaim(row, delayMs), leaseLeftMs());
    if (this.stopping) {
      await abandon();
      return;
    }
    const previous = this.loops.get(row.sessionId);
    if (previous) {
      // This process's own earlier loop for the session lost its lease (this
      // claim took it over) but has not ended yet: never run two loops of a
      // session. The stale one stops at its next step; claim again after.
      this.stopLoop(previous, "lease lost");
      await abandon(1_000);
      return;
    }
    let attached: AttachedTurn | undefined;
    let attachedSettledAtMs: number | null = null;
    try {
      const pending = await answerWithin(
        findUnprocessedOrchestratorTurnDispatch(this.db, row.sessionId),
        leaseLeftMs(),
      );
      if (pending) {
        attached = attachedTurn(pending);
        attachedSettledAtMs = pending.finishedAtMs;
      }
    } catch (error) {
      this.dbFailed("Postgres orchestrator re-attach read failed", error);
      await abandon(5_000);
      return;
    }
    let resumedByTimerAtMs: number | undefined;
    if (row.takeover) countOrchestratorEvent(this.config.observability, "takeover");
    // A loop parked while its turn ran is woken by the turn settling (or by
    // its safety-net timer); that is neither a signal nor a loop timer.
    if (row.nextWakeAtMs !== null) {
      const signalMadeDue = row.lastSignalAtMs !== null && row.lastSignalAtMs >= row.nextWakeAtMs;
      if (!signalMadeDue && !attached && Number.isFinite(row.nextWakeAtMs))
        resumedByTimerAtMs = row.nextWakeAtMs;
      if (row.takeover) {
        // The owner's lease expired first: lease expiry, not wake latency.
        observeOrchestratorStage(
          this.config.observability,
          "takeover",
          row.nowMs - (signalMadeDue ? row.lastSignalAtMs! : row.nextWakeAtMs),
        );
      } else if (signalMadeDue) {
        observeOrchestratorStage(
          this.config.observability,
          "wake_to_loop",
          row.nowMs - row.lastSignalAtMs!,
        );
      } else if (!attached) {
        observeOrchestratorStage(
          this.config.observability,
          "timer_lateness",
          row.nowMs - row.nextWakeAtMs,
        );
      } else if (attachedSettledAtMs !== null) {
        // A loop parked while its turn ran, woken by the turn settling.
        observeOrchestratorStage(
          this.config.observability,
          "settle_to_loop",
          row.nowMs - attachedSettledAtMs,
        );
      }
    }
    if (this.stopping) {
      await abandon();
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
      leaseValidUntilMs,
      parkingTurn: null,
      freshDispatch: null,
      done: Promise.resolve(),
    };
    this.loops.set(row.sessionId, state);
    const host = this.createHost(state, attached, resumedByTimerAtMs);
    state.done = this.config.workflow(host).then(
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
        // Shutdown hands the lease back. A loop whose local lease ran out
        // (renewals failed) tries too: if nobody took the session over, the
        // compare-and-set frees it for an immediate claim instead of waiting
        // for the expired-lease takeover.
        if (outcome.reason === "shutdown" || outcome.reason === "lease expired") {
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
        this.recordSessionFailure("Postgres session run failed", state.sessionId, outcome);
        this.config.onRunFailed?.({
          sessionId: state.sessionId,
          workflowId: state.row.workflowId,
          runId: state.runId,
          error: outcome,
        });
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
      this.recordSessionFailure("Postgres session loop failed", state.sessionId, outcome);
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
      // A freed slot matters only to a claim skipped for lack of one; due
      // sessions otherwise come with their hint, wake-up or the poll.
      if (this.claimSkippedAtCapacity) this.kickClaim();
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

  /** Now on the database clock (see dbClock). */
  private dbNow(): number {
    return this.dbClock.now();
  }

  /** `requestedAtMs` (monotonic): when the statement that returned `row` was sent. */
  private applyRow(state: LoopState, row: OrchestratorSessionRow, requestedAtMs: number): void {
    this.dbClock.observe(row.nowMs, requestedAtMs);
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
          const requestedAtMs = performance.now();
          const row = await readOrchestratorSession(this.db, state.sessionId);
          this.dbHealthy();
          if (!row) {
            this.stopLoop(state, "lease lost");
            return;
          }
          this.applyRow(state, row, requestedAtMs);
        } while (state.refreshAgain);
      } catch (error) {
        this.dbFailed("Postgres orchestrator session read failed", error);
      } finally {
        state.refreshing = null;
      }
    })();
    return state.refreshing;
  }

  /** Stop a loop whose lease may have expired: another process may own the session now. */
  private leaseExpired(state: LoopState): boolean {
    if (performance.now() < state.leaseValidUntilMs) return false;
    this.stopLoop(state, "lease expired");
    return true;
  }

  /** Single-flight renewal; a failure retries every `renewRetryMs` until one succeeds. */
  private renewLeases(): Promise<void> {
    if (this.renewing) return this.renewing;
    const run = this.renewOnce().finally(() => {
      this.renewing = null;
    });
    this.renewing = run;
    return run;
  }

  private async renewOnce(): Promise<void> {
    const loops = [...this.loops.values()].filter((loop) =>
      loop.stop.signal.aborted ? loop.stop.signal.reason === "shutdown" : !this.leaseExpired(loop),
    );
    if (loops.length === 0) return;
    const requestedAtMs = performance.now();
    try {
      // Rows another transaction holds are skipped (busy), not waited on:
      // they keep their old database lease and local deadline and are
      // retried shortly; a loop that never gets through stops at its deadline.
      // No answer for half a lease counts as failed, in time to retry.
      const { renewed, busy } = await answerWithin(
        renewOrchestratorSessionLeases(this.db, {
          owner: this.owner,
          leaseMs: this.options.leaseMs,
          sessions: loops.map((loop) => ({ sessionId: loop.sessionId, epoch: loop.epoch })),
        }),
        Math.floor(this.options.leaseMs / 2),
      );
      this.dbHealthy();
      const held = new Map(renewed.map((row) => [row.sessionId, row]));
      const skipped = new Set(busy);
      for (const loop of loops) {
        const row = held.get(loop.sessionId);
        if (row) {
          loop.leaseValidUntilMs = requestedAtMs + this.options.leaseMs;
          this.applyRow(loop, row, requestedAtMs);
        } else if (skipped.has(loop.sessionId)) continue;
        else if (this.loops.get(loop.sessionId) === loop) this.stopLoop(loop, "lease lost");
      }
      if (skipped.size > 0) this.retryRenewalSoon();
    } catch (error) {
      this.dbFailed("Postgres orchestrator lease renewal failed", error, "renew_error");
      this.retryRenewalSoon();
    }
  }

  private retryRenewalSoon(): void {
    if (this.renewRetry) return;
    this.renewRetry = setTimeout(() => {
      this.renewRetry = undefined;
      void this.renewLeases();
    }, this.options.renewRetryMs);
    this.renewRetry.unref?.();
  }

  // -------------------------------------------------------------------------
  // Turn outcomes

  private watchDispatch(id: string, fresh = false): Promise<OrchestratorTurnDispatchRow> {
    return new Promise((resolve) => {
      const list = this.watched.get(id) ?? [];
      list.push(resolve);
      this.watched.set(id, list);
      // A dispatch this process just inserted is queued: its outcome comes
      // from the hint or the poll, so no read now.
      if (!fresh) void this.pollDispatches([id]);
    });
  }

  private async pollDispatches(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    try {
      const rows = await readOrchestratorTurnDispatches(this.db, ids);
      this.dbHealthy();
      const parking = new Set<string>();
      for (const loop of this.loops.values()) if (loop.parkingTurn) parking.add(loop.parkingTurn);
      for (const row of rows) {
        if (row.state === "queued" || row.state === "running") continue;
        if (parking.has(row.id)) continue;
        const resolvers = this.watched.get(row.id);
        if (!resolvers) continue;
        this.watched.delete(row.id);
        for (const resolve of resolvers) resolve(row);
      }
    } catch (error) {
      this.dbFailed("Postgres orchestrator dispatch read failed", error);
    }
  }

  private async sweep(): Promise<void> {
    try {
      // Declare turns lost only after a full turn lease of healthy access:
      // after an outage every runner gets that long to renew first.
      const markLost = this.healthyFor(this.options.turnLeaseMs);
      const swept = await sweepOrchestratorTurnDispatches(this.db, {
        retentionMs: this.options.dispatchRetentionMs,
        purgeLimit: 500,
        // Keep going while batches come back full, bounded per pass.
        maxBatches: 20,
        markLost,
        onLost: (count) =>
          countOrchestratorEvent(this.config.observability, "lost_dispatch", count),
      });
      this.dbHealthy();
      this.sweepBacklogged = swept.backlogged;
      if (swept.purged)
        countOrchestratorEvent(this.config.observability, "purged_dispatch", swept.purged);
    } catch (error) {
      // Whether the purge keeps up is unknown now: count the backlog again.
      this.sweepBacklogged = true;
      this.dbFailed("Postgres orchestrator sweep failed", error, "sweep_error");
    }
  }

  /**
   * On a slow cadence: report claim lag (the API warns when due sessions wait
   * and no control process runs the engine), and remove idle
   * rows of sessions that no longer exist (deleted sessions, workspaces or
   * accounts; a live loop removes its own row when it sees the deletion).
   */
  private async reportStatus(): Promise<void> {
    if (this.reporting || this.stopping) return;
    this.reporting = true;
    try {
      const status = await orchestratorCoordinatorStatus(this.db, {
        taskQueue: this.taskQueue,
        ...(this.sweepBacklogged ? { retentionMs: this.options.dispatchRetentionMs } : {}),
      });
      const gauge = this.config.observability?.setGauge?.bind(this.config.observability);
      gauge?.({
        name: ORCHESTRATOR_DUE_SESSIONS_METRIC,
        help: "Postgres orchestrator: sessions due on this control queue that no loop has claimed yet (claim lag).",
        labels: { task_queue: this.taskQueue },
        value: status.dueSessions,
      });
      gauge?.({
        name: ORCHESTRATOR_OLDEST_DUE_METRIC,
        help: "Postgres orchestrator: how long the oldest unclaimed due session has waited.",
        labels: { task_queue: this.taskQueue },
        value: (status.oldestDueAgeMs ?? 0) / 1000,
      });
      gauge?.({
        name: ORCHESTRATOR_ACTIVE_LOOPS_METRIC,
        help: "Postgres orchestrator: session loops this process runs (capped by OPENGENI_ORCHESTRATOR_MAX_SESSION_LOOPS).",
        labels: { task_queue: this.taskQueue },
        value: this.loops.size,
      });
      gauge?.({
        name: ORCHESTRATOR_PARKED_SESSIONS_METRIC,
        help: "Postgres orchestrator: sessions on this control queue with no loop, waiting on a future wake (a timer, a post-turn hold or a running turn).",
        labels: { task_queue: this.taskQueue },
        value: status.parkedSessions ?? 0,
      });
      gauge?.({
        name: ORCHESTRATOR_PURGE_BACKLOG_METRIC,
        help: "Postgres orchestrator: processed turn dispatches past retention not yet removed (counted up to 10000).",
        value: status.purgeBacklog ?? 0,
      });
      // Through a transaction pooler there is no LISTEN connection to report.
      if (this.config.notifications) {
        gauge?.({
          name: ORCHESTRATOR_LISTEN_CONNECTED_METRIC,
          help: "Postgres orchestrator: 1 while this process's LISTEN connection is up (wake-ups then arrive without waiting for the polls).",
          labels: { role: "control" },
          value: this.config.notifications.connected() ? 1 : 0,
        });
      }
      if (Date.now() - this.lastRetentionAtMs >= this.options.retentionIdleMs / 4) {
        this.lastRetentionAtMs = Date.now();
        await this.removeDeletedSessions();
      }
    } catch (error) {
      this.recordError("Postgres orchestrator status report failed", error);
    } finally {
      this.reporting = false;
    }
  }

  private async removeDeletedSessions(): Promise<void> {
    let removed = 0;
    // Idle rows of live sessions stay idle: page past them, a bounded number
    // of pages per pass, and start over from the oldest once the end is reached.
    for (let page = 0; page < RETENTION_PAGES_PER_PASS; page += 1) {
      const idle = await listIdleOrchestratorSessions(this.db, {
        limit: RETENTION_PAGE_SIZE,
        idleForMs: this.options.retentionIdleMs,
        after: this.retentionCursor,
      });
      const last = idle[idle.length - 1];
      this.retentionCursor =
        idle.length === RETENTION_PAGE_SIZE && last
          ? { updatedAtMs: last.updatedAtMs, sessionId: last.sessionId }
          : null;
      if (this.stopping) return;
      // Set-based: one workspace read per page, one scoped sessions read per
      // workspace, and one delete for the page.
      const deleted = await definitivelyDeletedSessions(this.db, idle);
      removed += await removeIdleOrchestratorSessions(
        this.db,
        idle.filter((row) => deleted.has(row.sessionId)),
      );
      if (this.retentionCursor === null) break;
    }
    if (removed > 0) {
      this.config.observability?.info?.(
        orchestratorLogMessage("Postgres orchestrator removed rows of deleted sessions", {
          removed,
        }),
        { surface: "postgres_orchestrator" },
      );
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

  private wakeOutboxActivity(): ActivityRecord[string] | undefined {
    const identity = this.config.wakeOutbox;
    return identity ? this.activities[identity.activityType] : undefined;
  }

  private pumpWakeOutbox(): Promise<void> {
    const dispatch = this.wakeOutboxActivity();
    const identity = this.config.wakeOutbox;
    if (!dispatch || !identity || this.stopping) return Promise.resolve();
    if (this.outboxRunning) {
      this.outboxAgain = true;
      return this.outboxRunning;
    }
    this.outboxRunning = (async () => {
      // Yield first: a body that ends synchronously would run its `finally`
      // before this promise is stored and leave the single-flight flag set.
      await Promise.resolve();
      this.outboxPassStartedAtMs = Date.now();
      try {
        do {
          this.outboxAgain = false;
          await runControlActivity(
            dispatch,
            [],
            { ...CONTROL_ACTIVITY_OPTIONS, startToCloseTimeoutMs: 5 * 60_000, maximumAttempts: 1 },
            {
              activityId: randomUUID(),
              activityType: identity.activityType,
              taskQueue: this.taskQueue,
              workflowId: identity.workflowId,
              workflowRunId: `pg:${randomUUID()}`,
              workflowType: identity.workflowType,
            },
            this.lifetime.signal,
          );
        } while (this.outboxAgain && !this.stopping);
        this.outboxSucceededAtMs = Date.now();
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

  private createHost(
    state: LoopState,
    attached: AttachedTurn | undefined,
    resumedByTimerAtMs: number | undefined,
  ): SessionLoopHost {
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
    /** Before acting for the session: the lease may have run out while renewals failed. */
    const ensureLease = () => {
      if (stop.aborted || this.leaseExpired(state)) {
        throw new SessionLoopStopped(String(stop.reason));
      }
    };
    const claim = { epoch: state.epoch, owner: this.owner };
    const call = <T>(
      name: string,
      options: ControlActivityOptions,
      args: unknown[],
      gate?: ActivityAttemptGate,
    ) => {
      const fn = this.activities[name];
      if (!fn) throw new Error(`activity ${name} is not registered`);
      ensureLease();
      return runControlActivity<T>(fn, args, options, identity(name), stop, gate);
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
        return await call("peekSessionWork", PEEK_ACTIVITY_OPTIONS, [value], this.peeks);
      },
      maybeContinueGoal: (value) => call("maybeContinueGoal", GOAL_ACTIVITY_OPTIONS, [value]),
      turn: {
        dispatch: async (start: TurnDispatchStart) => {
          ensureLease();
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
          state.freshDispatch = dispatchId;
          return dispatchId;
        },
        outcome: async (dispatchId): Promise<TurnOutcome> => {
          const fresh = state.freshDispatch === dispatchId;
          state.freshDispatch = null;
          return turnOutcome(await this.watchDispatch(dispatchId, fresh));
        },
        cancel: async (dispatchId) => {
          ensureLease();
          this.watched.delete(dispatchId);
          if (!(await requestOrchestratorTurnCancel(this.db, dispatchId, claim))) {
            // Another claim owns the session (or the turn was settled by a
            // claim that is no longer this one): that loop decides.
            this.stopLoop(state, "lease lost");
            throw new SessionLoopStopped("lease lost");
          }
        },
        processed: async (dispatchId) => {
          ensureLease();
          if (
            !(await markOrchestratorTurnDispatchProcessed(
              this.db,
              { id: dispatchId, sessionId: state.sessionId },
              claim,
            ))
          ) {
            this.stopLoop(state, "lease lost");
            throw new SessionLoopStopped("lease lost");
          }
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
      appliedSettlement: async (attemptId) => {
        // Activity sets without it (test harnesses) keep the plain `stale`.
        if (!this.activities.readAppliedSessionInterruption) return null;
        const result = await call<{ applied: "paused" | "continue" | null }>(
          "readAppliedSessionInterruption",
          CONTROL_ACTIVITY_OPTIONS,
          [
            {
              accountId: row.accountId!,
              workspaceId: row.workspaceId,
              sessionId: row.sessionId,
              attemptId,
              workflowId: row.workflowId,
            },
          ],
        );
        return result.applied;
      },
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
      ...(resumedByTimerAtMs !== undefined ? { resumedByTimerAtMs } : {}),
      now: () => this.dbNow(),
      random: this.config.random ?? Math.random,
      warn: (message, fields) =>
        this.config.observability?.warn?.(
          orchestratorLogMessage(message, { sessionId: state.sessionId, ...fields }),
          { surface: "postgres_orchestrator" },
        ),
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
      const deadline =
        timeoutMs === undefined ? Number.POSITIVE_INFINITY : this.dbNow() + timeoutMs;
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
          // Arm this process's wake-up from its own park (no read needed);
          // the claim lookahead covers deadlines past the next poll.
          if (timeoutMs !== undefined && timeoutMs <= 2 * this.options.claimPollMs)
            this.armWake(deadline);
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
      let parkTimer: ReturnType<typeof setTimeout> | undefined;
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
          clearTimeout(parkTimer);
          options?.signal?.removeEventListener("abort", onAbort);
          state.waiters.delete(waiter);
        },
      };
      state.waiters.add(waiter);
      options?.signal?.addEventListener("abort", onAbort, { once: true });
      const parkTurn = options?.parkTurn;
      if (parkTurn && timeoutMs === undefined && this.options.parkTurnAfterMs > 0) {
        // The loop only waits for its running turn: give the slot back. The
        // turn's settlement (or a signal) makes the session due again and
        // the next claim re-attaches; the safety-net deadline only covers a
        // lost settlement wake (settlements and signals are durable).
        const attempt = async () => {
          if (!state.waiters.has(waiter) || stop.aborted || this.stopping) return;
          let parked = false;
          state.parkingTurn = parkTurn.dispatchId;
          try {
            parked =
              !this.leaseExpired(state) &&
              (await releaseOrchestratorSession(this.db, {
                sessionId: state.sessionId,
                epoch: state.epoch,
                owner: this.owner,
                counters: state.row.counters,
                nextWakeAtMs: this.dbNow() + this.options.parkedTurnRecheckMs,
                holdUntilMs: null,
                whileTurnRuns: {
                  dispatchId: parkTurn.dispatchId,
                  settledSeq: state.row.dispatchSettledSeq,
                },
              }));
            this.dbHealthy();
          } catch (error) {
            this.dbFailed("Postgres orchestrator could not park a loop while its turn runs", error);
          } finally {
            state.parkingTurn = null;
          }
          if (parked) {
            this.watched.delete(parkTurn.dispatchId);
            this.stopLoop(state, "parked");
            return;
          }
          // An outcome held back during the attempt is delivered now.
          void this.pollDispatches([parkTurn.dispatchId]);
          // A signal or the turn's settlement landed first: catch up (the
          // waiter or the outcome resolves), then try again later.
          await this.scheduleRefresh(state);
          if (state.waiters.has(waiter) && !stop.aborted) {
            parkTimer = setTimeout(() => void attempt(), this.options.parkTurnAfterMs);
          }
        };
        parkTimer = setTimeout(() => void attempt(), this.options.parkTurnAfterMs);
      }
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
