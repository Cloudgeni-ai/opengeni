import { asyncLocalStorage, CancelledFailure, Context, type Info } from "@temporalio/activity";

// Derived from Context: @temporalio/common is not a direct dependency of this app.
type Logger = Context["log"];
type MetricMeter = Context["metricMeter"];

/**
 * Runs existing activity functions outside a Temporal worker.
 *
 * Activities read `Context.current()` for heartbeats, cancellation and their
 * identity. The Postgres orchestrator executes the same functions, so it
 * supplies a structurally identical Context: heartbeats go to the owning
 * lease (turn dispatch or job), cancellation rejects with the same
 * `CancelledFailure(reason)` shapes Temporal uses ("CANCELLED",
 * "WORKER_SHUTDOWN", "TIMED_OUT"), and `info` names the Postgres owner.
 *
 * The Context constructor is an SDK implementation detail of
 * @temporalio/activity; the orchestrator-activity-context test pins it.
 */
/** An activity of a workflow, by the names its Temporal identity uses. */
export type OrchestratorNamedActivity = { workflowType: string; activityType: string };

export type OrchestratorCancelReason = "CANCELLED" | "WORKER_SHUTDOWN" | "TIMED_OUT";

export type OrchestratorActivityIdentity = {
  activityId: string;
  activityType: string;
  /** Queue the work was taken from (for logs and metrics). */
  taskQueue: string;
  /** Owner of the call: the session loop or job that scheduled it. */
  workflowId: string;
  /** `pg:`-prefixed owner run id, so attempt rows tell the engines apart. */
  workflowRunId: string;
  workflowType: string;
  attempt?: number;
  heartbeatTimeoutMs?: number;
  startToCloseTimeoutMs?: number;
  heartbeatDetails?: unknown;
  namespace?: string;
};

export type OrchestratorActivityExecution = {
  context: Context;
  /** Request cancellation. Idempotent; the first reason wins. */
  cancel: (reason: OrchestratorCancelReason) => void;
  cancelReason: () => OrchestratorCancelReason | undefined;
};

const POSTGRES_ORCHESTRATOR_RUN_ID_PREFIX = "pg:";

export function isPostgresOrchestratorRunId(runId: string | null | undefined): boolean {
  return typeof runId === "string" && runId.startsWith(POSTGRES_ORCHESTRATOR_RUN_ID_PREFIX);
}

const noopMetric = {
  add: () => undefined,
  record: () => undefined,
  set: () => undefined,
  withTags: () => noopMetric,
};

const noopMetricMeter = {
  createCounter: () => noopMetric,
  createHistogram: () => noopMetric,
  createGauge: () => noopMetric,
  withTags: () => noopMetricMeter,
} as unknown as MetricMeter;

function consoleLogger(identity: OrchestratorActivityIdentity): Logger {
  const attributes = {
    sdkComponent: "activity",
    activityId: identity.activityId,
    activityType: identity.activityType,
    taskQueue: identity.taskQueue,
    workflowId: identity.workflowId,
    orchestrator: "postgres",
  };
  const write =
    (level: string) =>
    (message: string, meta?: Record<string, unknown>): void => {
      if (level === "TRACE" || level === "DEBUG") return;
      const line = JSON.stringify({ level, message, ...attributes, ...meta });
      if (level === "ERROR" || level === "WARN") console.error(line);
      else console.log(line);
    };
  return {
    log: (level: string, message: string, meta?: Record<string, unknown>) =>
      write(level)(message, meta),
    trace: write("TRACE"),
    debug: write("DEBUG"),
    info: write("INFO"),
    warn: write("WARN"),
    error: write("ERROR"),
  } as Logger;
}

export function createOrchestratorActivityExecution(
  identity: OrchestratorActivityIdentity,
  options: {
    heartbeat: (details?: unknown) => void;
    logger?: Logger;
    metricMeter?: MetricMeter;
    nowMs?: () => number;
  },
): OrchestratorActivityExecution {
  const now = options.nowMs?.() ?? Date.now();
  const taskToken = new TextEncoder().encode(`${identity.workflowRunId}/${identity.activityId}`);
  const info: Info = {
    taskToken,
    base64TaskToken: Buffer.from(taskToken).toString("base64"),
    activityId: identity.activityId,
    activityType: identity.activityType,
    activityNamespace: identity.namespace ?? "opengeni-postgres",
    attempt: identity.attempt ?? 1,
    isLocal: false,
    workflowExecution: { workflowId: identity.workflowId, runId: identity.workflowRunId },
    workflowNamespace: identity.namespace ?? "opengeni-postgres",
    workflowType: identity.workflowType,
    scheduledTimestampMs: now,
    scheduleToCloseTimeoutMs: 0,
    startToCloseTimeoutMs: identity.startToCloseTimeoutMs ?? 0,
    currentAttemptScheduledTimestampMs: now,
    ...(identity.heartbeatTimeoutMs !== undefined
      ? { heartbeatTimeoutMs: identity.heartbeatTimeoutMs }
      : {}),
    heartbeatDetails: identity.heartbeatDetails,
    taskQueue: identity.taskQueue,
    namespace: identity.namespace ?? "opengeni-postgres",
  } as Info;
  const abortController = new AbortController();
  const cancellationDetails: { details?: unknown } = {};
  let reason: OrchestratorCancelReason | undefined;
  let rejectCancelled!: (error: CancelledFailure) => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    rejectCancelled = reject;
  });
  // Same as the SDK: an activity that never awaits `cancelled` must not raise
  // an unhandled rejection.
  cancelled.catch(() => undefined);
  const ContextConstructor = Context as unknown as new (...args: unknown[]) => Context;
  const context = new ContextConstructor(
    info,
    cancelled,
    abortController.signal,
    options.heartbeat,
    undefined,
    options.logger ?? consoleLogger(identity),
    options.metricMeter ?? noopMetricMeter,
    cancellationDetails,
  );
  return {
    context,
    cancel: (next) => {
      if (reason !== undefined) return;
      reason = next;
      const error = new CancelledFailure(next);
      abortController.abort(error);
      rejectCancelled(error);
    },
    cancelReason: () => reason,
  };
}

/** Run `fn` with `execution.context` as `Context.current()`. */
export function runInOrchestratorActivityContext<T>(
  execution: Pick<OrchestratorActivityExecution, "context">,
  fn: () => Promise<T>,
): Promise<T> {
  return asyncLocalStorage.run(execution.context, fn);
}
