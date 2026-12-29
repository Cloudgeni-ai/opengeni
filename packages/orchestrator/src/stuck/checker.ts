import { sql } from "drizzle-orm";
import { sessionWorkflowWakesDue, type Database } from "@opengeni/db";
import { rawRows } from "@opengeni/db/raw-rows";
import { flushOrchestratorHints, sendOrchestratorHint } from "../wake/hints";
import {
  describeOrchestratorError,
  notifyOrchestratorWakeOutbox,
  ORCHESTRATOR_CANCEL_CHANNEL,
  ORCHESTRATOR_DISPATCH_CHANNEL,
  ORCHESTRATOR_WAKE_CHANNEL,
} from "../sql/sessions";
import { countOrchestratorEvent, type OrchestratorObservability } from "../metrics";
import {
  clearStuckScheduleClaims,
  findStuckActiveJobs,
  findStuckCancelledTurns,
  findStuckDueSessions,
  findStuckExpiredSessionLeases,
  findStuckExpiredTurnLeases,
  findStuckOverdueJobs,
  findStuckUnknownStepJobs,
  findStuckQueuedTurns,
  findStuckScheduleFires,
  findStuckUnwokenOutcomes,
  markStuckTurnsLost,
  releaseStuckSessionLeases,
  stillActiveJobs,
  wakeStuckOutcomeSessions,
} from "./sql";

/**
 * The stuck-work checker (docs/postgres-orchestrator.md §5, "Stuck work"): a
 * periodic safety net inside the Postgres engine that finds work that should
 * be progressing but is not, repairs it through the engine's own fenced path,
 * counts it and logs it. It never runs work itself: a repair frees a lease,
 * declares a dead turn lost, makes a session due, re-sends a wake-up or asks
 * pg-boss's supervisor to expire a job; the normal claim, pickup, tick or
 * lane then takes it, under the same fences as always. Every repair is a
 * compare-and-set on what the check observed (or an idempotent hint), so a
 * normal path racing it wins or loses cleanly and work runs at most once.
 *
 * Processes start it only while the Postgres engine runs; it reads only
 * Postgres-owned rows. Control workers elect one checker per scope and slot:
 * each slot (every `checkEveryMs`, aligned to the wall clock) one process
 * holds a transaction-level advisory lock while it checks and for
 * `electionHoldMs` after the slot starts, and the others skip that slot.
 */

export const ORCHESTRATOR_STUCK_WORK_KINDS = [
  "session_due_unclaimed",
  "session_lease_expired",
  "turn_lease_expired",
  "turn_outcome_unwoken",
  "turn_queued_unpicked",
  "turn_cancel_unacknowledged",
  "wake_outbox_stalled",
  "schedule_fire_overdue",
  "job_overdue",
  "job_active_expired",
  "job_unknown_step",
] as const;
export type OrchestratorStuckWorkKind = (typeof ORCHESTRATOR_STUCK_WORK_KINDS)[number];

/**
 * What the checker did about a stuck item: `hint` re-sent its wake-up,
 * `release` freed an expired session lease, `mark_lost` declared a dead turn
 * lost, `wake` made a session due, `notify` asked every coordinator to pump
 * the wake outbox, `nudge` dropped an impossible schedule claim or woke the
 * tick, `supervise` ran pg-boss's expiry pass, and `none` changed nothing
 * (the normal path got there first, the repair waits for healthy database
 * access, or this process has no safe repair for it).
 */
const STUCK_WORK_ACTIONS = [
  "hint",
  "release",
  "mark_lost",
  "wake",
  "notify",
  "nudge",
  "supervise",
  "none",
] as const;
export type OrchestratorStuckWorkAction = (typeof STUCK_WORK_ACTIONS)[number];

const SESSION_KINDS: readonly OrchestratorStuckWorkKind[] = [
  "session_due_unclaimed",
  "session_lease_expired",
  "turn_lease_expired",
  "turn_outcome_unwoken",
  "turn_queued_unpicked",
  "turn_cancel_unacknowledged",
];
const SCHEDULE_KINDS: readonly OrchestratorStuckWorkKind[] = ["schedule_fire_overdue"];
const JOB_KINDS: readonly OrchestratorStuckWorkKind[] = [
  "job_overdue",
  "job_active_expired",
  "job_unknown_step",
];

/**
 * Conservative defaults. Every grace is several times the normal path's own
 * cadence (claim poll 1 s, takeover and lost-turn sweep 5 s, turn pickup
 * 2 s, schedule tick 1 s, lane poll 2 s, pg-boss expiry pass every 30 s
 * per queue), so only
 * work the normal path failed to move is flagged. Legitimately long work is
 * never measured: a running turn or loop with a live lease, a parked timer
 * in the future, a saturated queue with live workers.
 */
const STUCK_WORK_DEFAULTS = {
  checkEveryMs: 60_000,
  /** Random delay after the slot start, so the fleet does not query in lockstep. */
  checkJitterMs: 2_000,
  /**
   * How long past its slot's start the elected checker holds the election
   * (the jitter plus a margin for timer lag), so a process whose timer fires
   * later in the slot finds it taken.
   */
  electionHoldMs: 5_000,
  /** Items per kind and check (the gauges count up to this). */
  limit: 100,
  /** An on-demand pg-boss supervise pass is abandoned after this long. */
  superviseTimeoutMs: 30_000,
  graceMs: {
    session_due_unclaimed: 2 * 60_000,
    session_lease_expired: 2 * 60_000,
    turn_lease_expired: 2 * 60_000,
    turn_outcome_unwoken: 2 * 60_000,
    turn_queued_unpicked: 10 * 60_000,
    turn_cancel_unacknowledged: 10 * 60_000,
    wake_outbox_stalled: 5 * 60_000,
    schedule_fire_overdue: 2 * 60_000,
    job_overdue: 5 * 60_000,
    // pg-boss expires active jobs in its monitor pass, which runs every
    // monitorIntervalSeconds (30 s, orchestratorPgBossOptions); allow several
    // passes.
    job_active_expired: 2 * 60_000,
    // A job whose step no running worker has is put back every minute; a
    // rolling deploy normally ends well within this.
    job_unknown_step: 10 * 60_000,
  } satisfies Record<OrchestratorStuckWorkKind, number>,
} as const;

/** What the checker needs from this process's session coordinator (optional). */
export type OrchestratorStuckWorkCoordinatorPort = {
  /** Claim now (and look for expired leases), instead of at the next poll. */
  kickClaim?(options?: { expired?: boolean }): void;
  /**
   * Loop slots this process has free. With none free, due sessions may be
   * waiting for capacity (the claim-lag metric covers that), so the checker
   * does not call them stuck.
   */
  freeLoopSlots?(): number;
  /** The workflow-wake outbox pump of this process, when it runs one. */
  wakeOutboxPumpState?(): {
    enabled: boolean;
    inFlightSinceMs: number | null;
    lastSucceededAtMs: number | null;
  };
};

export type OrchestratorStuckWorkCheckerOptions = {
  db: Database;
  observability?: OrchestratorObservability;
  /** The session engine's kinds: sessions of `taskQueue` and turns of `turnTaskQueue`. */
  sessions?: {
    taskQueue: string;
    turnTaskQueue: string;
    coordinator?: OrchestratorStuckWorkCoordinatorPort;
  };
  /** User schedules; `wakeTick` wakes this process's schedule tick. */
  schedules?: { wakeTick?: () => void };
  /** pg-boss jobs: the orchestrator's queues, and this process's supervisor and lanes. */
  jobs?: {
    /** `ORCHESTRATOR_JOB_QUEUE_NAMES` (from `@opengeni/orchestrator/jobs`). */
    queues: readonly string[];
    /** Queues this process's lanes take (a wake reaches only those). */
    localQueues?: readonly string[];
    /** pg-boss's expiry pass for one queue (`boss.supervise(queue)`). */
    supervise?: (queue: string) => Promise<void>;
    /** Wake this process's lanes now instead of at their next poll. */
    wakeLanes?: () => void;
  };
  /**
   * Declaring a lease dead (`release`, `mark_lost`, `supervise`) waits until
   * this process had healthy database access for this long, so after an
   * outage every owner gets a full lease to renew first (invariant 5). Pass
   * the longest session or turn lease; default 60 s.
   */
  healthyBeforeExpiryMs?: number;
  checkEveryMs?: number;
  electionHoldMs?: number;
  /** Elect one checker per slot (default true; a test drives one checker). */
  elect?: boolean;
  /**
   * Check every slot on the checker's own timer (default true). A test that
   * drives checks only through runNow turns it off, so the timer never takes
   * a slot from under it.
   */
  timer?: boolean;
  graceMs?: Partial<Record<OrchestratorStuckWorkKind, number>>;
};

/** One stuck item and what was done about it (also the log line). */
export type OrchestratorStuckWorkCase = {
  kind: OrchestratorStuckWorkKind;
  action: OrchestratorStuckWorkAction;
  /** How long past the point it should have progressed (from the database clock). */
  overdueMs: number;
  /**
   * Already stuck at the previous check (overdue past grace plus one check
   * interval) and not since moved by the normal path.
   */
  persistent: boolean;
  /** Why nothing changed when `action` is `none`. */
  reason?: "resolved" | "awaiting_health" | "no_local_repair" | "repair_failed";
  ids: Record<string, string>;
};

export type OrchestratorStuckWorkReport = {
  /** This process ran the elected part of the check (false: another process holds the slot). */
  elected: boolean;
  cases: OrchestratorStuckWorkCase[];
  stuck: Partial<Record<OrchestratorStuckWorkKind, number>>;
  persistent: Partial<Record<OrchestratorStuckWorkKind, number>>;
  /** SQL statements this check ran (detections, repairs, hints). */
  statements: number;
  durationMs: number;
};

export type OrchestratorStuckWorkChecker = {
  /** Run one check now (tests and operators); the timer keeps running. */
  runNow(): Promise<OrchestratorStuckWorkReport>;
  close(): Promise<void>;
};

const STUCK_WORK_METRIC = "opengeni_orchestrator_stuck_work_total";
const STUCK_ITEMS_METRIC = "opengeni_orchestrator_stuck_work";
const STUCK_PERSISTENT_METRIC = "opengeni_orchestrator_stuck_work_persistent";
const STUCK_OLDEST_METRIC = "opengeni_orchestrator_stuck_work_oldest_seconds";
const CHECK_DURATION_METRIC = "opengeni_orchestrator_stuck_check_duration_seconds";
const CHECK_STATEMENTS_METRIC = "opengeni_orchestrator_stuck_check_statements";
const CHECK_SUCCESS_METRIC = "opengeni_orchestrator_stuck_check_last_success_timestamp_seconds";

type Resolved = Pick<
  OrchestratorStuckWorkCheckerOptions,
  "db" | "observability" | "sessions" | "schedules" | "jobs"
> & {
  healthyBeforeExpiryMs: number;
  checkEveryMs: number;
  electionHoldMs: number;
  elect: boolean;
  grace: Record<OrchestratorStuckWorkKind, number>;
  scope: string;
  kinds: OrchestratorStuckWorkKind[];
};

type CheckerState = {
  /** Successful checks without a gap since then (invariant 5). */
  healthySinceMs: number | null;
  lastSuccessAtMs: number | null;
  /** The wake outbox was due with a stalled local pump at the previous check. */
  outboxStalledSinceMs: number | null;
  outboxDueAtMs: number | null;
};

function resolve(options: OrchestratorStuckWorkCheckerOptions): Resolved {
  const kinds: OrchestratorStuckWorkKind[] = [];
  if (options.sessions) kinds.push(...SESSION_KINDS);
  if (options.sessions?.coordinator?.wakeOutboxPumpState) kinds.push("wake_outbox_stalled");
  if (options.schedules) kinds.push(...SCHEDULE_KINDS);
  if (options.jobs) kinds.push(...JOB_KINDS);
  const scope = [
    options.sessions ? `sessions:${options.sessions.taskQueue}` : null,
    options.schedules ? "schedules" : null,
    options.jobs ? "jobs" : null,
  ]
    .filter(Boolean)
    .join("+");
  return {
    ...options,
    healthyBeforeExpiryMs: options.healthyBeforeExpiryMs ?? 60_000,
    checkEveryMs: options.checkEveryMs ?? STUCK_WORK_DEFAULTS.checkEveryMs,
    electionHoldMs: options.electionHoldMs ?? STUCK_WORK_DEFAULTS.electionHoldMs,
    elect: options.elect !== false,
    grace: { ...STUCK_WORK_DEFAULTS.graceMs, ...options.graceMs },
    scope: scope || "none",
    kinds,
  };
}

/** Counts the statements a check runs (its cost), on the same pool. */
function countingDatabase(db: Database): { db: Database; statements: () => number } {
  let statements = 0;
  const counted = new Proxy(db, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (property === "execute" && typeof value === "function") {
        return (...args: unknown[]) => {
          statements += 1;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return typeof value === "function" ? (value as Function).bind(target) : value;
    },
  });
  return { db: counted, statements: () => statements };
}

/** Start the periodic checker. Close it with the engine. */
export function startOrchestratorStuckWorkChecker(
  options: OrchestratorStuckWorkCheckerOptions,
): OrchestratorStuckWorkChecker {
  const config = resolve(options);
  const state: CheckerState = {
    healthySinceMs: null,
    lastSuccessAtMs: null,
    outboxStalledSinceMs: null,
    outboxDueAtMs: null,
  };
  initializeCounters(config);
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<OrchestratorStuckWorkReport | undefined> | null = null;
  const run = (): Promise<OrchestratorStuckWorkReport | undefined> => {
    if (running) return running;
    running = checkOnce(config, state)
      .catch((error: unknown) => {
        recordCheckFailure(config, state, error);
        return undefined;
      })
      .finally(() => {
        running = null;
      });
    return running;
  };
  const arm = () => {
    if (closed || options.timer === false) return;
    const now = Date.now();
    // Aligned to the wall clock, so every control worker tries in the same
    // slot and the election admits one; jittered within the slot.
    const delay =
      config.checkEveryMs -
      (now % config.checkEveryMs) +
      Math.random() * STUCK_WORK_DEFAULTS.checkJitterMs;
    timer = setTimeout(() => {
      void run().finally(arm);
    }, delay);
    timer.unref?.();
  };
  arm();
  return {
    runNow: async () => {
      await running?.catch(() => undefined);
      return await checkOnce(config, state);
    },
    close: async () => {
      closed = true;
      clearTimeout(timer);
      await running?.catch(() => undefined);
    },
  };
}

/** One check. `state` carries the health and outbox observations between checks. */
async function checkOnce(
  config: Resolved,
  state: CheckerState,
): Promise<OrchestratorStuckWorkReport> {
  const started = performance.now();
  const counted = countingDatabase(config.db);
  const cases: OrchestratorStuckWorkCase[] = [];
  const slotStartMs = Date.now() - (Date.now() % config.checkEveryMs);
  // Health before this check (a check that fails does not count).
  const healthy = healthyFor(config, state, config.healthyBeforeExpiryMs);
  // The wake-outbox pump is this process's own: every process checks it.
  if (config.kinds.includes("wake_outbox_stalled")) {
    cases.push(...(await checkWakeOutbox(config, counted.db, state)));
  }
  const electedKinds = config.kinds.filter((kind) => kind !== "wake_outbox_stalled");
  let elected = true;
  let electionStatements = 0;
  if (electedKinds.length > 0) {
    const work = () => checkElected(config, counted.db, healthy);
    if (config.elect) {
      elected = false;
      let worked = false;
      try {
        await config.db.transaction(async (tx) => {
          electionStatements += 1;
          const [row] = await rawRows<{ elected: boolean }>(
            tx,
            sql`select pg_try_advisory_xact_lock(hashtext('opengeni_orchestrator_stuck_work'),
              hashtext(${config.scope})) as elected`,
          );
          if (row?.elected !== true) return;
          elected = true;
          // The checks and repairs run on the pool, outside this transaction,
          // so they commit at once and hold no row lock during the hold.
          cases.push(...(await work()));
          worked = true;
          // Hold the slot: a process whose timer fires later in it finds the
          // lock taken and skips, so one check runs per slot.
          const holdMs = slotStartMs + config.electionHoldMs - Date.now();
          if (holdMs > 0) {
            electionStatements += 1;
            await rawRows(tx, sql`select pg_sleep(${Math.min(holdMs, 60_000) / 1000}) as slept`);
          }
        });
      } catch (error) {
        // A failed hold (a statement timeout, a dropped connection) does not
        // undo a check that already ran: at worst another process checks too.
        if (!worked) throw error;
      }
    } else {
      cases.push(...(await work()));
    }
  }
  await flushOrchestratorHints(counted.db);
  const report: OrchestratorStuckWorkReport = {
    elected,
    cases,
    stuck: {},
    persistent: {},
    statements: counted.statements() + electionStatements,
    durationMs: performance.now() - started,
  };
  for (const item of cases) {
    report.stuck[item.kind] = (report.stuck[item.kind] ?? 0) + 1;
    if (item.persistent) report.persistent[item.kind] = (report.persistent[item.kind] ?? 0) + 1;
  }
  recordCheckSuccess(config, state);
  emitReport(config, report, elected ? config.kinds : ["wake_outbox_stalled"]);
  return report;
}

function healthyFor(config: Resolved, state: CheckerState, ms: number): boolean {
  const now = Date.now();
  return (
    state.healthySinceMs !== null &&
    state.lastSuccessAtMs !== null &&
    now - state.lastSuccessAtMs <= healthGapMs(config) &&
    now - state.healthySinceMs >= ms
  );
}

/** A longer gap between successful checks restarts the healthy period. */
function healthGapMs(config: Resolved): number {
  return 2 * config.checkEveryMs + STUCK_WORK_DEFAULTS.checkJitterMs + config.electionHoldMs;
}

function recordCheckSuccess(config: Resolved, state: CheckerState): void {
  const now = Date.now();
  if (state.lastSuccessAtMs === null || now - state.lastSuccessAtMs > healthGapMs(config)) {
    state.healthySinceMs = now;
  }
  state.lastSuccessAtMs = now;
}

function recordCheckFailure(config: Resolved, state: CheckerState, error: unknown): void {
  state.healthySinceMs = null;
  config.observability?.warn?.(
    `Postgres orchestrator stuck-work check failed (${config.scope}): ${describeOrchestratorError(error)}`,
    { surface: "postgres_orchestrator" },
  );
}

const persistentAfter = (config: Resolved, kind: OrchestratorStuckWorkKind, overdueMs: number) =>
  overdueMs >= config.grace[kind] + config.checkEveryMs;

function stuckCase(
  config: Resolved,
  kind: OrchestratorStuckWorkKind,
  overdueMs: number,
  ids: Record<string, string>,
  action: OrchestratorStuckWorkAction,
  reason?: OrchestratorStuckWorkCase["reason"],
): OrchestratorStuckWorkCase {
  return {
    kind,
    action,
    overdueMs: Math.round(overdueMs),
    persistent: reason !== "resolved" && persistentAfter(config, kind, overdueMs),
    ...(reason ? { reason } : {}),
    ids,
  };
}

async function checkElected(
  config: Resolved,
  db: Database,
  healthy: boolean,
): Promise<OrchestratorStuckWorkCase[]> {
  const cases: OrchestratorStuckWorkCase[] = [];
  if (config.sessions) cases.push(...(await checkSessions(config, db, healthy)));
  if (config.schedules) cases.push(...(await checkSchedules(config, db)));
  if (config.jobs) cases.push(...(await checkJobs(config, db, healthy)));
  return cases;
}

async function checkSessions(
  config: Resolved,
  db: Database,
  healthy: boolean,
): Promise<OrchestratorStuckWorkCase[]> {
  const sessions = config.sessions!;
  const { grace } = config;
  const { limit } = STUCK_WORK_DEFAULTS;
  const cases: OrchestratorStuckWorkCase[] = [];
  const wakeHint = (sessionId: string, taskQueue: string) =>
    sendOrchestratorHint(db, ORCHESTRATOR_WAKE_CHANNEL, { sessionId, taskQueue, leased: false });
  let kick = false;

  // Due sessions nobody claimed: re-send the wake-up (every coordinator of
  // the queue hears it and claims through the fenced claim). Read before the
  // releases below, which make their sessions due. A process with no free
  // loop slot cannot tell a lost wake from a queue waiting for capacity.
  const saturated = (sessions.coordinator?.freeLoopSlots?.() ?? 1) <= 0;
  const due = saturated
    ? []
    : await findStuckDueSessions(db, {
        taskQueue: sessions.taskQueue,
        graceMs: grace.session_due_unclaimed,
        limit,
      });
  for (const row of due) {
    wakeHint(row.sessionId, row.taskQueue);
    kick = true;
    cases.push(stuckCase(config, "session_due_unclaimed", row.overdueMs, sessionIds(row), "hint"));
  }

  // Expired session leases nobody took over: free them for the next claim.
  const expired = await findStuckExpiredSessionLeases(db, {
    taskQueue: sessions.taskQueue,
    graceMs: grace.session_lease_expired,
    limit,
  });
  if (expired.length > 0) {
    const released = healthy
      ? new Set(
          (
            await releaseStuckSessionLeases(db, {
              sessions: expired,
              graceMs: grace.session_lease_expired,
            })
          ).map((row) => {
            wakeHint(row.sessionId, row.taskQueue);
            return row.sessionId;
          }),
        )
      : new Set<string>();
    if (released.size > 0) kick = true;
    for (const row of expired) {
      const done = released.has(row.sessionId);
      cases.push(
        stuckCase(
          config,
          "session_lease_expired",
          row.overdueMs,
          { ...sessionIds(row), owner: row.leaseOwner ?? "", epoch: String(row.epoch) },
          done ? "release" : "none",
          done ? undefined : healthy ? "resolved" : "awaiting_health",
        ),
      );
    }
  }
  if (kick) sessions.coordinator?.kickClaim?.({ expired: true });

  // Settled turns whose parked session was never woken: make it due.
  const unwoken = await findStuckUnwokenOutcomes(db, {
    taskQueue: sessions.taskQueue,
    graceMs: grace.turn_outcome_unwoken,
    limit,
  });
  if (unwoken.length > 0) {
    const woken = new Set(
      (
        await wakeStuckOutcomeSessions(db, {
          sessionIds: [...new Set(unwoken.map((row) => row.sessionId))],
        })
      ).map((row) => {
        wakeHint(row.sessionId, row.taskQueue);
        return row.sessionId;
      }),
    );
    if (woken.size > 0) sessions.coordinator?.kickClaim?.();
    for (const row of unwoken) {
      const done = woken.has(row.sessionId);
      cases.push(
        stuckCase(
          config,
          "turn_outcome_unwoken",
          row.overdueMs,
          { ...dispatchIds(row), state: row.state },
          done ? "wake" : "none",
          done ? undefined : "resolved",
        ),
      );
    }
  }

  // Running turns whose worker is gone and that no sweeper declared lost.
  const dead = await findStuckExpiredTurnLeases(db, {
    graceMs: grace.turn_lease_expired,
    limit,
  });
  if (dead.length > 0) {
    const lost = healthy
      ? await markStuckTurnsLost(db, {
          dispatchIds: dead.map((row) => row.dispatchId),
          graceMs: grace.turn_lease_expired,
        })
      : [];
    if (lost.length) countOrchestratorEvent(config.observability, "lost_dispatch", lost.length);
    for (const row of lost) {
      sendOrchestratorHint(db, ORCHESTRATOR_DISPATCH_CHANNEL, {
        id: row.id,
        sessionId: row.sessionId,
        taskQueue: row.taskQueue,
        state: "lost",
      });
      if (row.sessionUnleased && row.sessionTaskQueue)
        wakeHint(row.sessionId, row.sessionTaskQueue);
    }
    const marked = new Set(lost.map((row) => row.id));
    for (const row of dead) {
      const done = marked.has(row.dispatchId);
      cases.push(
        stuckCase(
          config,
          "turn_lease_expired",
          row.overdueMs,
          { ...dispatchIds(row), owner: row.workerLeaseOwner ?? "" },
          done ? "mark_lost" : "none",
          done ? undefined : healthy ? "resolved" : "awaiting_health",
        ),
      );
    }
  }

  // Queued turns no worker of the queue picks up: re-send the queued hint.
  const queued = await findStuckQueuedTurns(db, {
    taskQueue: sessions.turnTaskQueue,
    graceMs: grace.turn_queued_unpicked,
    leaseLapseMs: grace.turn_lease_expired,
    limit,
  });
  for (const row of queued) {
    sendOrchestratorHint(db, ORCHESTRATOR_DISPATCH_CHANNEL, {
      id: row.dispatchId,
      sessionId: row.sessionId,
      taskQueue: row.taskQueue,
      state: "queued",
    });
    cases.push(stuckCase(config, "turn_queued_unpicked", row.overdueMs, dispatchIds(row), "hint"));
  }

  // Cancelled turns still running: re-send the cancel hint (the owner
  // re-reads the row and aborts only if the row asks for it).
  const cancelled = await findStuckCancelledTurns(db, {
    graceMs: grace.turn_cancel_unacknowledged,
    limit,
  });
  for (const row of cancelled) {
    sendOrchestratorHint(db, ORCHESTRATOR_CANCEL_CHANNEL, { id: row.dispatchId });
    cases.push(
      stuckCase(
        config,
        "turn_cancel_unacknowledged",
        row.overdueMs,
        { ...dispatchIds(row), owner: row.workerLeaseOwner ?? "" },
        "hint",
      ),
    );
  }
  return cases;
}

/**
 * The wake outbox stalls when it stays due while this process's pump makes
 * no successful pass: due at two checks in a row with no pass succeeding in
 * between and none in flight for less than `wake_outbox_stalled` grace. A
 * busy outbox keeps the pump passing every few seconds and never matches.
 * The repair asks every coordinator to pump (NOTIFY on the outbox channel);
 * delivery itself is the revision-fenced dispatcher activity.
 */
async function checkWakeOutbox(
  config: Resolved,
  db: Database,
  state: CheckerState,
): Promise<OrchestratorStuckWorkCase[]> {
  const pump = config.sessions?.coordinator?.wakeOutboxPumpState?.();
  if (!pump?.enabled) {
    state.outboxDueAtMs = null;
    state.outboxStalledSinceMs = null;
    return [];
  }
  const now = Date.now();
  const due = await sessionWorkflowWakesDue(db);
  if (!due) {
    state.outboxDueAtMs = null;
    state.outboxStalledSinceMs = null;
    return [];
  }
  const previous = state.outboxDueAtMs;
  state.outboxDueAtMs = now;
  if (previous === null) return [];
  const passedSince = pump.lastSucceededAtMs !== null && pump.lastSucceededAtMs >= previous;
  const passRunning =
    pump.inFlightSinceMs !== null && now - pump.inFlightSinceMs < config.grace.wake_outbox_stalled;
  if (passedSince || passRunning) {
    state.outboxStalledSinceMs = null;
    return [];
  }
  state.outboxStalledSinceMs ??= previous;
  const overdueMs = now - (pump.lastSucceededAtMs ?? state.outboxStalledSinceMs);
  await notifyOrchestratorWakeOutbox(db);
  return [
    {
      kind: "wake_outbox_stalled",
      action: "notify",
      overdueMs: Math.round(overdueMs),
      persistent: state.outboxStalledSinceMs < previous,
      ids: {
        ...(pump.lastSucceededAtMs !== null
          ? { last_pass: new Date(pump.lastSucceededAtMs).toISOString() }
          : {}),
        ...(pump.inFlightSinceMs !== null
          ? { in_flight_since: new Date(pump.inFlightSinceMs).toISOString() }
          : {}),
      },
    },
  ];
}

async function checkSchedules(
  config: Resolved,
  db: Database,
): Promise<OrchestratorStuckWorkCase[]> {
  const graceMs = config.grace.schedule_fire_overdue;
  const overdue = await findStuckScheduleFires(db, { graceMs, limit: STUCK_WORK_DEFAULTS.limit });
  if (overdue.length === 0) return [];
  const cleared = new Set(
    await clearStuckScheduleClaims(db, {
      taskIds: overdue.filter((row) => row.claimBeyondMax).map((row) => row.taskId),
      graceMs,
    }),
  );
  const wakeTick = config.schedules?.wakeTick;
  wakeTick?.();
  return overdue.map((row) =>
    stuckCase(
      config,
      "schedule_fire_overdue",
      row.overdueMs,
      { task: row.taskId, workspace: row.workspaceId },
      cleared.has(row.taskId) || wakeTick ? "nudge" : "none",
      cleared.has(row.taskId) || wakeTick ? undefined : "no_local_repair",
    ),
  );
}

async function checkJobs(
  config: Resolved,
  db: Database,
  healthy: boolean,
): Promise<OrchestratorStuckWorkCase[]> {
  const jobs = config.jobs!;
  const cases: OrchestratorStuckWorkCase[] = [];
  const jobIds = (row: {
    jobId: string;
    queue: string;
    workflowType: string | null;
    workflowId: string | null;
  }) => ({
    job: row.jobId,
    queue: row.queue,
    ...(row.workflowType ? { workflow_type: row.workflowType } : {}),
    ...(row.workflowId ? { workflow: row.workflowId } : {}),
  });

  // Waiting jobs no lane takes: wake this process's lanes (they fetch
  // through pg-boss as always). Another process's lane (the turn lane runs
  // on turn workers) has no local repair: the alert is the signal.
  const overdue = await findStuckOverdueJobs(db, {
    queues: jobs.queues,
    graceMs: config.grace.job_overdue,
    limit: STUCK_WORK_DEFAULTS.limit,
  });
  let wokeLanes = false;
  for (const row of overdue) {
    const local = jobs.wakeLanes !== undefined && (jobs.localQueues ?? []).includes(row.queue);
    if (local && !wokeLanes) {
      wokeLanes = true;
      try {
        jobs.wakeLanes!();
      } catch {
        // A closing runtime: the next check sees the job again.
      }
    }
    cases.push(
      stuckCase(
        config,
        "job_overdue",
        row.overdueMs,
        jobIds(row),
        local ? "wake" : "none",
        local ? undefined : "no_local_repair",
      ),
    );
  }

  // Jobs only workers without their step have fetched since the grace: no
  // running release knows them (the runtime fails them after a day). There
  // is nothing to repair locally; the persistent alert is the signal.
  const unknown = await findStuckUnknownStepJobs(db, {
    queues: jobs.queues,
    graceMs: config.grace.job_unknown_step,
    limit: STUCK_WORK_DEFAULTS.limit,
  });
  for (const row of unknown) {
    cases.push(
      stuckCase(config, "job_unknown_step", row.overdueMs, jobIds(row), "none", "no_local_repair"),
    );
  }

  // Active jobs past their deadline that no supervisor expired: run
  // pg-boss's own expiry pass for their queues (it fails or retries them,
  // and the old worker's settlement is fenced on the attempt).
  const expired = await findStuckActiveJobs(db, {
    queues: jobs.queues,
    graceMs: config.grace.job_active_expired,
    limit: STUCK_WORK_DEFAULTS.limit,
  });
  if (expired.length > 0) {
    let repaired = new Set<string>();
    if (healthy && jobs.supervise) {
      const supervise = jobs.supervise;
      for (const queue of new Set(expired.map((row) => row.queue))) {
        try {
          await withTimeout(supervise(queue), STUCK_WORK_DEFAULTS.superviseTimeoutMs);
        } catch (error) {
          config.observability?.warn?.(
            `Postgres orchestrator stuck-work supervise of ${queue} failed: ${describeOrchestratorError(error)}`,
            { surface: "postgres_orchestrator" },
          );
        }
      }
      const still = await stillActiveJobs(db, {
        queues: jobs.queues,
        jobIds: expired.map((row) => row.jobId),
      });
      repaired = new Set(expired.map((row) => row.jobId).filter((id) => !still.has(id)));
    }
    for (const row of expired) {
      const done = repaired.has(row.jobId);
      cases.push(
        stuckCase(
          config,
          "job_active_expired",
          row.overdueMs,
          jobIds(row),
          done ? "supervise" : "none",
          done
            ? undefined
            : !jobs.supervise
              ? "no_local_repair"
              : healthy
                ? "repair_failed"
                : "awaiting_health",
        ),
      );
    }
  }
  return cases;
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const sessionIds = (row: { sessionId: string; workspaceId: string }) => ({
  session: row.sessionId,
  workspace: row.workspaceId,
});
const dispatchIds = (row: { dispatchId: string; sessionId: string; workspaceId: string }) => ({
  dispatch: row.dispatchId,
  session: row.sessionId,
  workspace: row.workspaceId,
});

// ---------------------------------------------------------------------------
// Metrics and logs

function initializeCounters(config: Resolved): void {
  const increment = config.observability?.incrementCounter?.bind(config.observability);
  if (!increment) return;
  try {
    // Every series exists from the start, so `increase()` sees the first repair.
    for (const kind of config.kinds) {
      for (const action of STUCK_WORK_ACTIONS) {
        increment({
          name: STUCK_WORK_METRIC,
          help: STUCK_WORK_HELP,
          labels: { kind, action },
          amount: 0,
        });
      }
    }
  } catch {
    // Metrics are diagnostics only.
  }
}

const STUCK_WORK_HELP =
  "Postgres orchestrator stuck-work checker: stuck items found, by kind and by what the checker did (action none: nothing changed).";

function emitReport(
  config: Resolved,
  report: OrchestratorStuckWorkReport,
  kinds: readonly OrchestratorStuckWorkKind[],
): void {
  const observability = config.observability;
  for (const entry of report.cases) logCase(observability, entry);
  if (!observability) return;
  try {
    for (const entry of report.cases) {
      observability.incrementCounter?.({
        name: STUCK_WORK_METRIC,
        help: STUCK_WORK_HELP,
        labels: { kind: entry.kind, action: entry.action },
        amount: 1,
      });
    }
    const gauge = observability.setGauge?.bind(observability);
    if (!gauge) return;
    // A process that lost the slot's election reports 0 for the elected
    // kinds, so the fleet's max is the elected checker's latest view.
    for (const kind of config.kinds) {
      const covered = kinds.includes(kind);
      const oldest = report.cases
        .filter((entry) => entry.kind === kind)
        .reduce((max, entry) => Math.max(max, entry.overdueMs), 0);
      gauge({
        name: STUCK_ITEMS_METRIC,
        help: "Postgres orchestrator: items the stuck-work checker found stuck at its last check (up to its per-kind limit).",
        labels: { kind },
        value: covered ? (report.stuck[kind] ?? 0) : 0,
      });
      gauge({
        name: STUCK_PERSISTENT_METRIC,
        help: "Postgres orchestrator: stuck items that were already stuck at the previous check (a repair did not clear them).",
        labels: { kind },
        value: covered ? (report.persistent[kind] ?? 0) : 0,
      });
      gauge({
        name: STUCK_OLDEST_METRIC,
        help: "Postgres orchestrator: how far past due the oldest stuck item of each kind was at the last check.",
        labels: { kind },
        value: covered ? oldest / 1000 : 0,
      });
    }
    const scope = config.scope;
    gauge({
      name: CHECK_DURATION_METRIC,
      help: "Postgres orchestrator: wall time of this process's last stuck-work check (excluding the election hold).",
      labels: { scope },
      value: report.durationMs / 1000,
    });
    gauge({
      name: CHECK_STATEMENTS_METRIC,
      help: "Postgres orchestrator: SQL statements this process's last stuck-work check ran.",
      labels: { scope },
      value: report.statements,
    });
    gauge({
      name: CHECK_SUCCESS_METRIC,
      help: "Postgres orchestrator: when this process last completed a stuck-work check (run here or covered by the elected process).",
      labels: { scope },
      value: Date.now() / 1000,
    });
  } catch {
    // Metrics are diagnostics only.
  }
}

/**
 * One line per stuck item. The identifiers are in the message text: plain
 * logs print only the message, and structured logs publish only reviewed
 * attribute names (`op` carries the kind, `outcome` the action, `delayMs`
 * how overdue it was).
 */
function logCase(
  observability: OrchestratorObservability | undefined,
  entry: OrchestratorStuckWorkCase,
): void {
  const ids = Object.entries(entry.ids)
    .map(([key, value]) => `${key}=${value}`)
    .join(" ");
  const message =
    `Postgres orchestrator stuck work: kind=${entry.kind} action=${entry.action}` +
    `${entry.reason ? ` reason=${entry.reason}` : ""} overdue_ms=${entry.overdueMs}` +
    ` persistent=${entry.persistent}${ids ? ` ${ids}` : ""}`;
  const attributes = {
    surface: "postgres_orchestrator",
    op: entry.kind,
    outcome: entry.action,
    delayMs: entry.overdueMs,
    ...(entry.reason ? { reason: entry.reason } : {}),
  };
  // Work the normal path already moved is only informative.
  const log =
    entry.reason === "resolved"
      ? observability?.info
      : (observability?.warn ?? observability?.info);
  try {
    log?.call(observability, message, attributes);
  } catch {
    // Logging is diagnostics only.
  }
}
