import type { FailureOrigin, Observability } from "@opengeni/observability";

/**
 * How a turn attempt ended. `waiting_capacity` is an attempt that parked
 * because no subscription account has capacity for it: it is a wait, not a
 * retry, so it is neither `recovering` nor in opengeni_turn_recoveries_total.
 */
export type TurnOutcome = "completed" | "failed" | "cancelled" | "recovering" | "waiting_capacity";

/**
 * Why a turn attempt ended recovering. A closed set chosen at each recovery
 * site: `provider` (the model provider or its subscription lease), `route_change`
 * (the session's active sandbox was deliberately moved mid-turn, so the turn
 * continues on its new machine in a fresh attempt), `organization_limit` (the
 * organization already runs as many boxes as its plan allows, so the turn
 * parks until one drains), `sandbox`,
 * `tool` (MCP and first-party tool setup), `worker` (shutdown or death),
 * `customer_tool_server` (setup of a tool server the customer attached failed),
 * `database` (settlement could not be written), `control` (admission holds)
 * and `other`.
 */
export type TurnRecoveryCause =
  | "provider"
  | "route_change"
  | "organization_limit"
  | "sandbox"
  | "tool"
  | "customer_tool_server"
  | "worker"
  | "database"
  | "control"
  | "other";

export type WorkerDeathRecoveryOutcome = "recovering" | "exhausted";

const turnTrackers = new WeakMap<Observability, TurnLifecycleMetrics>();

export const TURN_OUTCOMES: readonly TurnOutcome[] = [
  "completed",
  "failed",
  "cancelled",
  "recovering",
  "waiting_capacity",
];

export const TURN_RECOVERY_CAUSES: readonly TurnRecoveryCause[] = [
  "provider",
  "route_change",
  "organization_limit",
  "sandbox",
  "tool",
  "customer_tool_server",
  "worker",
  "database",
  "control",
  "other",
];

export const TURN_RECOVERIES_METRIC = {
  name: "opengeni_turn_recoveries_total",
  help: 'Agent turn attempts that ended recovering, by bounded cause. Each also counts as opengeni_turns_total{outcome="recovering"}.',
} as const;

export const WORKER_DEATH_RECOVERY_OUTCOMES: readonly WorkerDeathRecoveryOutcome[] = [
  "recovering",
  "exhausted",
];

export const WORKER_DEATH_TIMEOUT_TYPES = ["heartbeat", "schedule_to_start"] as const;

export function turnLifecycleMetricsFor(observability: Observability): TurnLifecycleMetrics {
  const existing = turnTrackers.get(observability);
  if (existing) {
    return existing;
  }
  const tracker = new TurnLifecycleMetrics(observability);
  turnTrackers.set(observability, tracker);
  return tracker;
}

export class TurnLifecycleMetrics {
  private readonly attempts = new Map<string, { startedAt: number; lastProgressAt: number }>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly observability: Observability,
    private readonly options: {
      now?: () => number;
      refreshIntervalMs?: number;
    } = {},
  ) {}

  start(input: { attemptId: string }): void {
    const now = this.now();
    this.attempts.set(input.attemptId, { startedAt: now, lastProgressAt: now });
    this.ensureTimer();
    this.refreshGauges();
  }

  progress(input: { attemptId: string }): void {
    const attempt = this.attempts.get(input.attemptId);
    if (!attempt) return;
    attempt.lastProgressAt = this.now();
  }

  finish(input: {
    attemptId: string;
    outcome: TurnOutcome | null;
    failureOrigin?: FailureOrigin;
    durationSeconds?: number;
    /** Required in spirit for `recovering`; an unset cause is counted as `other`. */
    recoveryCause?: TurnRecoveryCause | null | undefined;
  }): void {
    const startedAt = this.attempts.get(input.attemptId)?.startedAt;
    if (startedAt !== undefined) {
      this.attempts.delete(input.attemptId);
    }
    if (input.outcome) {
      const observedDuration =
        input.durationSeconds ??
        (startedAt === undefined ? 0 : Math.max(0, (this.now() - startedAt) / 1000));
      this.observability.incrementCounter({
        name: "opengeni_turns_total",
        help: "Total agent turns by terminal outcome.",
        labels: {
          outcome: input.outcome,
          failure_origin: input.outcome === "failed" ? (input.failureOrigin ?? "platform") : "none",
        },
      });
      if (input.outcome === "recovering") {
        this.observability.incrementCounter({
          ...TURN_RECOVERIES_METRIC,
          labels: { cause: input.recoveryCause ?? "other" },
        });
      }
      this.observability.observeHistogram({
        name: "opengeni_turn_duration_seconds",
        help: "Agent turn duration in seconds by terminal outcome.",
        labels: { outcome: input.outcome },
        value: observedDuration,
      });
    }
    this.refreshGauges();
    if (this.attempts.size === 0) {
      this.stopTimer();
    }
  }

  refreshGauges(): void {
    this.observability.setGauge({
      name: "opengeni_turns_inflight",
      help: "Current number of in-flight physical agent-turn attempts in this worker process.",
      value: this.attempts.size,
    });
    this.observability.setGauge({
      name: "opengeni_turn_oldest_inflight_age_seconds",
      help: "Age in seconds of the oldest in-flight physical agent-turn attempt in this worker process.",
      value: this.oldestInflightAgeSeconds(),
    });
    this.observability.setGauge({
      name: "opengeni_turn_oldest_no_progress_age_seconds",
      help: "Seconds since durable progress for the least recently progressing in-flight physical agent-turn attempt.",
      value: this.oldestNoProgressAgeSeconds(),
    });
  }

  stop(): void {
    this.attempts.clear();
    this.refreshGauges();
    this.stopTimer();
  }

  private oldestInflightAgeSeconds(): number {
    if (this.attempts.size === 0) {
      return 0;
    }
    let oldest = Number.POSITIVE_INFINITY;
    for (const { startedAt } of this.attempts.values()) {
      oldest = Math.min(oldest, startedAt);
    }
    return Math.max(0, (this.now() - oldest) / 1000);
  }

  private oldestNoProgressAgeSeconds(): number {
    if (this.attempts.size === 0) return 0;
    let leastRecentProgress = Number.POSITIVE_INFINITY;
    for (const { lastProgressAt } of this.attempts.values()) {
      leastRecentProgress = Math.min(leastRecentProgress, lastProgressAt);
    }
    return Math.max(0, (this.now() - leastRecentProgress) / 1000);
  }

  private ensureTimer(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => this.refreshGauges(), this.options.refreshIntervalMs ?? 15_000);
    this.timer.unref?.();
  }

  private stopTimer(): void {
    if (!this.timer) {
      return;
    }
    clearInterval(this.timer);
    this.timer = null;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}
