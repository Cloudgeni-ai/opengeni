import {
  type AutomationInventoryCount,
  CAPACITY_WAITING_TURN_PROVIDERS,
  type CapacityWaitingTurnProvider,
  type CapacityWaitingTurnSummary,
  QUEUED_TURN_HOLDS,
  type QueuedTurnHold,
  type QueuedTurnHoldSummary,
} from "@opengeni/db";
import type { Observability } from "@opengeni/observability";
import {
  type TelemetryScheduler,
  createTelemetryClock,
  telemetryInterval,
  telemetryScheduler,
} from "../telemetry-scheduler";
import { nonnegativeFinite, optionalTemporalNumber, requiredTemporalNumber } from "./values";

export type TurnTaskQueueStats = {
  /** Temporal activity tasks ready for a turn worker to accept. */
  eligibleBacklog: number;
  oldestBacklogAgeSeconds: number;
  tasksAddRate: number;
  tasksDispatchRate: number;
};

export type TurnTaskQueueIdentity = { temporalNamespace: string; taskQueue: string };

export type TurnTaskQueueReadOptions = { signal: AbortSignal; deadline: number };

export function turnTaskQueueMetricLabels(identity: TurnTaskQueueIdentity) {
  return { temporal_namespace: identity.temporalNamespace, task_queue: identity.taskQueue };
}

export type TemporalTurnTaskQueueStats = {
  approximateBacklogCount?: unknown;
  approximateBacklogAge?: {
    seconds?: unknown;
    nanos?: unknown;
  } | null;
  tasksAddRate?: unknown;
  tasksDispatchRate?: unknown;
} | null;

export function recordTurnsQueuedGauge(observability: Observability, value: number): void {
  observability.setGauge({
    name: "opengeni_turns_queued",
    help: "Current number of durable queued session turns, including prompts held behind a running turn, a Pause, a failed turn or a required human action. Not a worker backlog; see opengeni_turns_queued_by_hold.",
    value,
  });
}

/**
 * Split the durable queued-turn count by what holds each prompt. Only `ready`
 * prompts are waiting for dispatch. A `ready` prompt older than a few seconds
 * is waiting somewhere before it runs: in the session's control activities
 * before any turn-queue task exists, or in the turn-queue backlog. Every class
 * is always published so an emptied class drops to 0.
 */
export function recordQueuedTurnHoldGauges(
  observability: Observability,
  summary: Record<QueuedTurnHold, QueuedTurnHoldSummary>,
): void {
  for (const hold of QUEUED_TURN_HOLDS) {
    const entry = summary[hold];
    observability.setGauge({
      name: "opengeni_turns_queued_by_hold",
      help: "Durable queued session turns by what holds them: ready (waiting for dispatch), behind_active_turn, paused, failed (resumes on the next message), requires_action, waiting_capacity (queued behind a turn parked on capacity; the parked turn itself is opengeni_turns_waiting_capacity) or cancelled.",
      labels: { hold },
      value: nonnegativeFinite(entry?.count ?? 0),
    });
    observability.setGauge({
      name: "opengeni_turns_queued_oldest_age_seconds",
      help: "Age in seconds of the oldest durable queued session turn in each hold class; 0 when the class is empty.",
      labels: { hold },
      value: nonnegativeFinite(entry?.oldestAgeSeconds ?? 0),
    });
  }
}

/**
 * Automations that exist right now, deployment-wide, by trigger kind and
 * status (deleted ones are not counted). The summary always carries every
 * kind and status, so an emptied class drops to 0.
 */
export function recordAutomationInventoryGauges(
  observability: Observability,
  counts: readonly AutomationInventoryCount[],
): void {
  for (const entry of counts) {
    observability.setGauge({
      name: "opengeni_automations",
      help: "Automations (scheduled tasks) that exist right now across the deployment, by trigger kind (clock, event, manual, once) and status (active, paused). Deleted automations are not counted.",
      labels: { trigger_kind: entry.triggerKind, status: entry.status },
      value: nonnegativeFinite(entry.count),
    });
  }
}

/**
 * Turns parked waiting for subscription capacity right now that run as soon
 * as capacity returns, by the provider they wait on: a paused or stopped
 * chat's wait, or a waiter the reconcile would supersede, is not counted. A
 * parked turn is its session's active turn, so the queued hold split above
 * never counts it. Every provider is always published so an emptied provider
 * drops to 0.
 */
export function recordCapacityWaitingTurnGauges(
  observability: Observability,
  summary: Record<CapacityWaitingTurnProvider, CapacityWaitingTurnSummary>,
): void {
  for (const provider of CAPACITY_WAITING_TURN_PROVIDERS) {
    const entry = summary[provider];
    observability.setGauge({
      name: "opengeni_turns_waiting_capacity",
      help: "Turns parked right now waiting for subscription capacity (usage limit or no eligible account) that run as soon as it returns, by the provider they wait on. Each is its session's active turn; waits in a paused or stopped chat are not counted.",
      labels: { provider },
      value: nonnegativeFinite(entry?.count ?? 0),
    });
    observability.setGauge({
      name: "opengeni_turns_waiting_capacity_oldest_age_seconds",
      help: "Seconds since the oldest turn now waiting for subscription capacity parked, by provider; 0 when none waits. A resumption that finds no capacity parks again and starts a new wait.",
      labels: { provider },
      value: nonnegativeFinite(entry?.oldestAgeSeconds ?? 0),
    });
  }
}

/**
 * Record the approximate shared turn-worker activity queue rather than Postgres
 * prompts. A paused human prompt is durable queue truth but is not runnable and
 * never reaches this Temporal task queue. DescribeTaskQueue's approximate
 * backlog count and age are explicitly documented by Temporal as autoscaling
 * signals.
 */
export function recordTurnTaskQueueStats(
  observability: Observability,
  stats: TurnTaskQueueStats,
  identity: TurnTaskQueueIdentity,
): void {
  const labels = turnTaskQueueMetricLabels(identity);
  // Invalid observations are failures, not a fabricated fresh zero. Validate
  // every field before publishing any portion of a new observation.
  const values = {
    backlog: requiredTemporalNumber(stats.eligibleBacklog, "eligibleBacklog", { integer: true }),
    age: requiredTemporalNumber(stats.oldestBacklogAgeSeconds, "oldestBacklogAgeSeconds"),
    add: requiredTemporalNumber(stats.tasksAddRate, "tasksAddRate"),
    dispatch: requiredTemporalNumber(stats.tasksDispatchRate, "tasksDispatchRate"),
  };
  observability.setGauge({
    name: "opengeni_turn_eligible_backlog",
    help: "Approximate Temporal activity backlog on the shared turn-worker queue, including video and retries.",
    labels,
    value: values.backlog,
  });
  observability.setGauge({
    name: "opengeni_turn_eligible_backlog_oldest_age_seconds",
    help: "Approximate age of the oldest eligible activity task on the shared turn-worker queue.",
    labels,
    value: values.age,
  });
  observability.setGauge({
    name: "opengeni_turn_eligible_tasks_add_rate",
    help: "Temporal activities added per second to the shared turn-worker queue over its rolling window.",
    labels,
    value: values.add,
  });
  observability.setGauge({
    name: "opengeni_turn_eligible_tasks_dispatch_rate",
    help: "Temporal activities dispatched per second from the shared turn-worker queue over its rolling window.",
    labels,
    value: values.dispatch,
  });
}

export function normalizeTurnTaskQueueStats(
  stats: TemporalTurnTaskQueueStats | undefined,
): TurnTaskQueueStats {
  if (!stats) {
    throw new Error("Temporal DescribeTaskQueue response omitted required stats");
  }
  if (typeof stats !== "object" || Array.isArray(stats)) {
    throw new Error("Temporal DescribeTaskQueue returned malformed stats");
  }
  const eligibleBacklog = requiredTemporalNumber(
    stats.approximateBacklogCount,
    "approximateBacklogCount",
    { integer: true },
  );
  let oldestBacklogAgeSeconds = 0;
  if (stats.approximateBacklogAge !== null && stats.approximateBacklogAge !== undefined) {
    if (
      typeof stats.approximateBacklogAge !== "object" ||
      Array.isArray(stats.approximateBacklogAge)
    ) {
      throw new Error("Temporal stats returned invalid approximateBacklogAge");
    }
    const seconds = optionalTemporalNumber(
      stats.approximateBacklogAge.seconds,
      "approximateBacklogAge.seconds",
      { integer: true },
    );
    const nanos = optionalTemporalNumber(
      stats.approximateBacklogAge.nanos,
      "approximateBacklogAge.nanos",
      { integer: true },
    );
    if (nanos >= 1_000_000_000) {
      throw new Error("Temporal approximateBacklogAge.nanos must be less than one second");
    }
    oldestBacklogAgeSeconds = seconds + nanos / 1_000_000_000;
  } else if (eligibleBacklog > 0) {
    throw new Error("Temporal stats omitted approximateBacklogAge for a nonzero backlog");
  }
  return {
    eligibleBacklog,
    oldestBacklogAgeSeconds,
    tasksAddRate: optionalTemporalNumber(stats.tasksAddRate, "tasksAddRate"),
    tasksDispatchRate: optionalTemporalNumber(stats.tasksDispatchRate, "tasksDispatchRate"),
  };
}

/** Requires a fresh metric registry/schema; pre-registered legacy unlabelled
 * queue gauges are not migrated in place. Each collector owns its native read. */
export function startTurnCapacityMonitor(input: {
  observability: Observability;
  identity: TurnTaskQueueIdentity;
  read: (options: TurnTaskQueueReadOptions) => Promise<TurnTaskQueueStats>;
  intervalMs?: number;
  readTimeoutMs?: number;
  closeTimeoutMs?: number;
  now?: () => number;
  monotonicNow?: () => number;
  scheduler?: TelemetryScheduler;
}): { close: () => Promise<void> } {
  const intervalMs = telemetryInterval(input.intervalMs ?? 15_000, "queue monitor intervalMs");
  const readTimeoutMs = telemetryInterval(
    input.readTimeoutMs ?? 5_000,
    "queue monitor readTimeoutMs",
  );
  const closeTimeoutMs = telemetryInterval(
    input.closeTimeoutMs ?? 1_000,
    "queue monitor closeTimeoutMs",
  );
  const scheduler = input.scheduler ?? telemetryScheduler;
  const labels = turnTaskQueueMetricLabels(input.identity);
  const wallClock = createTelemetryClock(input.now ?? Date.now);
  const monotonicClock = createTelemetryClock(input.monotonicNow ?? (() => performance.now()));
  let startedAt = wallClock.read();
  const readClock = () => {
    const wall = wallClock.read();
    const monotonic = monotonicClock.read();
    return wall === null || monotonic === null ? null : { wall, monotonic };
  };
  let lastSuccessAt: number | null = null;
  let lastReadSucceeded = false;
  let stopped = false;
  let running: {
    controller: AbortController;
    done: Promise<void>;
    cancelTimeout: () => void;
  } | null = null;
  let closePromise: Promise<void> | undefined;
  const safely = (action: () => void) => {
    try {
      action();
    } catch {
      /* Telemetry must not break the worker. */
    }
  };
  const recordStatus = (observation = readClock()) => {
    if (observation === null) lastReadSucceeded = false;
    const observedAt = wallClock.latest();
    startedAt ??= observedAt;
    const successAgeMs =
      observedAt === null ? 0 : observedAt - (lastSuccessAt ?? startedAt ?? observedAt);
    const set = (name: string, help: string, value: number) =>
      safely(() => input.observability.setGauge({ name, help, labels, value }));
    set(
      "opengeni_turn_capacity_monitor_last_read_success",
      "Whether the latest Temporal turn-queue capacity read completed successfully.",
      lastReadSucceeded ? 1 : 0,
    );
    set(
      "opengeni_turn_capacity_monitor_last_success_timestamp_seconds",
      "Unix timestamp of the latest successful Temporal turn-queue capacity read, or zero before one succeeds.",
      lastSuccessAt === null ? 0 : lastSuccessAt / 1_000,
    );
    set(
      "opengeni_turn_capacity_monitor_last_success_age_seconds",
      "Age of the latest successful Temporal turn-queue capacity read, or monitor age before one succeeds.",
      Math.max(0, successAgeMs / 1_000),
    );
    set(
      "opengeni_turn_capacity_monitor_fresh",
      "Whether the latest read succeeded and the shared activity-queue gauges are within three monitor intervals.",
      lastReadSucceeded && lastSuccessAt !== null && successAgeMs <= intervalMs * 3 ? 1 : 0,
    );
  };
  const refresh = () => {
    // Advance freshness age even while a Temporal read is hung. Old backlog
    // values remain observable for diagnosis but cease to be authoritative.
    if (stopped) return;
    const observation = readClock();
    recordStatus(observation);
    if (running || observation === null) return;
    const deadline = observation.wall + readTimeoutMs;
    if (!Number.isFinite(deadline) || deadline > Number.MAX_SAFE_INTEGER) {
      recordStatus(null);
      return;
    }
    const controller = new AbortController();
    const attempt = { controller, done: Promise.resolve(), cancelTimeout: () => {} };
    running = attempt;
    attempt.cancelTimeout = scheduler.timeout(() => {
      if (stopped || running !== attempt) return;
      lastReadSucceeded = false;
      recordStatus();
      controller.abort();
      // Keep the attempt owned until its native call settles. A misbehaving
      // reader ignoring cancellation must not cause overlapping RPCs.
    }, readTimeoutMs);
    let read: Promise<TurnTaskQueueStats>;
    try {
      read = input.read({ signal: controller.signal, deadline });
    } catch (error) {
      read = Promise.reject(error);
    }
    attempt.done = read
      .then((stats) => {
        if (stopped || controller.signal.aborted || running !== attempt) return;
        const completedAt = readClock();
        // A native RPC may settle before its deadline but its Promise callback
        // can run after it, ahead of a delayed JS timeout. Never restamp that old
        // response as fresh. Monotonic age also fences wall-clock adjustments.
        if (
          completedAt === null ||
          completedAt.wall >= deadline ||
          completedAt.monotonic - observation.monotonic >= readTimeoutMs
        ) {
          lastReadSucceeded = false;
          recordStatus(completedAt);
          controller.abort();
          return;
        }
        recordTurnTaskQueueStats(input.observability, stats, input.identity);
        lastSuccessAt = completedAt.wall;
        lastReadSucceeded = true;
        recordStatus(completedAt);
      })
      .catch(() => {
        if (stopped || controller.signal.aborted || running !== attempt) return;
        lastReadSucceeded = false;
        recordStatus();
        safely(() =>
          input.observability.warn("turn capacity monitor: Temporal task-queue stats failed", {
            // Do not export arbitrary server errors or credentials.
            errorClass: "WorkerTelemetryReadError",
            origin: "turn-capacity-monitor",
          }),
        );
      })
      .finally(() => {
        attempt.cancelTimeout();
        if (running === attempt) running = null;
      });
  };
  refresh();
  const stopTimer = scheduler.interval(refresh, intervalMs);
  return {
    close: () => {
      if (closePromise) return closePromise;
      stopped = true;
      stopTimer();
      lastReadSucceeded = false;
      recordStatus();
      const attempt = running;
      attempt?.cancelTimeout();
      attempt?.controller.abort();
      closePromise = attempt
        ? new Promise<void>((resolve) => {
            const cancel = scheduler.timeout(resolve, closeTimeoutMs);
            void attempt.done.then(() => {
              cancel();
              resolve();
            });
          })
        : Promise.resolve();
      return closePromise;
    },
  };
}
