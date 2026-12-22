import {
  failureOrigin,
  isCustomerEndpointMetricProvider,
  isCustomerManagedMetricProvider,
  type FailureOrigin,
} from "@opengeni/observability";
import { createHash } from "node:crypto";
import type { ResponsesTransportDiagnostic } from "@opengeni/network/responses-websocket";
import { errorCodeToJSON } from "@opengeni/agent-proto";
import {
  BundledSkillId,
  CREDIT_GRANT_CLASSES,
  SandboxBackend,
  type SessionEventType,
  type SkillReadKind,
  type SkillUseSource,
} from "@opengeni/contracts";
import {
  ACTIVE_USER_WINDOWS,
  CAPACITY_WAITING_TURN_PROVIDERS,
  QUEUED_TURN_HOLDS,
  type ActiveUserWindow,
  type AutomationInventoryCount,
  type CapacityWaitingTurnProvider,
  type CapacityWaitingTurnSummary,
  type CreditGrantTotals,
  type IdleInteractionInspection,
  type ModelCallTiming,
  type QueuedTurnHold,
  type QueuedTurnHoldSummary,
  type SessionEventAppendPhaseObservation,
} from "@opengeni/db";
import {
  natsClusterServersGauge,
  natsRecoveryCounter,
  natsSubscriptionTerminationCounter,
  type EventBusOptions,
  type EventLogger,
} from "@opengeni/events";
import type { Attributes, AttributeValue, Observability } from "@opengeni/observability";
import type { PromptCacheDiagnostics } from "@opengeni/contracts";
import type { InsightsUsageSource } from "@opengeni/contracts/insights-usage";
import type { CompanyBrainContributionReceipt } from "./model-context-contributions";
import {
  createTelemetryClock,
  telemetryInterval,
  telemetryScheduler,
  type TelemetryScheduler,
} from "./telemetry-scheduler";
import {
  MCP_LIFECYCLE_OUTCOMES,
  MCP_LIFECYCLE_POLICIES,
  MCP_SERVER_ORIGINS,
  MCP_TOOL_METRIC_EXTERNAL_LABEL,
  type ModelPreparationMeasurement,
  REPOSITORY_SKILL_DISCOVERY_ERROR_CLASSES,
  SANDBOX_OPERATION_PURPOSES,
  SELFHOSTED_INFRASTRUCTURE_FAULT_CLASSES,
  WORKSPACE_ARCHIVE_TRANSFER_PURPOSES,
  WORKSPACE_CAPTURE_SKIP_REASONS,
  isMcpToolMetricLabel,
  mcpServerOriginLabel,
  modelUsageTokenCountOrNull,
  type RuntimeMetricsHooks,
  type SelfhostedOpObservation,
  type SelfhostedOpObserver,
  type ToolPreparationPhaseMeasurement,
} from "@opengeni/runtime";
import { errorMessage } from "@opengeni/contracts/values";

export type TurnOutcome = "completed" | "failed" | "cancelled" | "recovering";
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
export type CreditMicrosKind = "usage" | "grant" | "topup" | "refund";
export type SandboxLeaseLiveness = "cold" | "warming" | "warm" | "draining";
export type CreditBalanceGauge = { accountId: string; balanceMicros: number };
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
export type SessionRecoveryBacklogStateSummary = {
  /** Every durable recovering session in this state with no active attempt. */
  count: number;
  /** Of those, sessions still inside the backoff their recovery request recorded. */
  scheduled: number;
  /** Seconds the single oldest candidate has been past its recovery due time; 0 when none is. */
  oldestOverdueSeconds: number;
};
export type SessionRecoveryBacklog = {
  quiescence_missing: SessionRecoveryBacklogStateSummary;
  projection_stale: SessionRecoveryBacklogStateSummary;
};
export type ContextCompactionPendingSummary = {
  pendingCount: number;
  oldestStartedAt: Date | null;
};

export type TemporalTurnTaskQueueStats = {
  approximateBacklogCount?: unknown;
  approximateBacklogAge?: {
    seconds?: unknown;
    nanos?: unknown;
  } | null;
  tasksAddRate?: unknown;
  tasksDispatchRate?: unknown;
} | null;

const turnTrackers = new WeakMap<Observability, TurnLifecycleMetrics>();
const modelRequestTrackers = new WeakMap<Observability, ModelRequestLifecycleMetrics>();
const creditBalanceGaugeAccounts = new WeakMap<Observability, Set<string>>();
const modelCacheCounterTotals = new WeakMap<Observability, Map<string, number>>();
const initializedContextCompactionMetrics = new WeakSet<Observability>();

// A worker process reaching one trillion tokens in one provider/cache counter is
// already far outside an ordinary scrape lifetime. Refuse further increments
// before floating-point precision can degrade; a restart resets both the
// process-local Prometheus registry and this guard together.
const MAX_MODEL_CACHE_COUNTER_TOTAL = 1_000_000_000_000;
const TURN_OUTCOMES: readonly TurnOutcome[] = ["completed", "failed", "cancelled", "recovering"];
const TURN_RECOVERY_CAUSES: readonly TurnRecoveryCause[] = [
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
const TURN_RECOVERIES_METRIC = {
  name: "opengeni_turn_recoveries_total",
  help: 'Agent turn attempts that ended recovering, by bounded cause. Each also counts as opengeni_turns_total{outcome="recovering"}.',
} as const;
const WORKER_DEATH_RECOVERY_OUTCOMES: readonly WorkerDeathRecoveryOutcome[] = [
  "recovering",
  "exhausted",
];
const WORKER_DEATH_TIMEOUT_TYPES = ["heartbeat", "schedule_to_start"] as const;
const CONTEXT_COMPACTION_TRIGGERS = ["auto", "operator", "proactive", "overflow"] as const;

export type ContextCompactionTrigger = (typeof CONTEXT_COMPACTION_TRIGGERS)[number];

const CONTEXT_COMPACTION_STARTS_METRIC = {
  name: "opengeni_context_compaction_starts_total",
  help: "Total durable context compaction starts, by trigger.",
} as const;
const CONTEXT_COMPACTIONS_METRIC = {
  name: "opengeni_context_compactions_total",
  help: "Total completed context compactions, by trigger.",
} as const;

/** Logger plus the closed-label subscription-termination and recovery counters and cluster gauge for NATS connections. */
export function observabilityEventBusOptions(
  observability: Observability,
): Pick<
  EventBusOptions,
  "logger" | "onSubscriptionTerminated" | "onRecovery" | "onClusterServers"
> {
  return {
    logger: observabilityEventLogger(observability),
    onSubscriptionTerminated: natsSubscriptionTerminationCounter(observability),
    onRecovery: natsRecoveryCounter(observability),
    onClusterServers: natsClusterServersGauge(observability),
  };
}

export function observabilityEventLogger(observability: Observability): EventLogger {
  return {
    debug: (message, attributes) => observability.debug(message, eventAttributes(attributes)),
    warn: (message, attributes) => observability.warn(message, eventAttributes(attributes)),
  };
}

function eventAttributes(attributes: Record<string, unknown> | undefined): Attributes | undefined {
  if (!attributes) {
    return undefined;
  }
  const projected: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    projected[key] = eventAttributeValue(value);
  }
  return projected;
}

function eventAttributeValue(value: unknown): AttributeValue {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

const SANDBOX_SETUP_OPERATIONS = new Set([
  "exec",
  "execCommand",
  "readFile",
  "writeFile",
  "listDir",
  "pathExists",
  "materializeEntry",
]);

/** Single provider round trips are sub-second when healthy; the tail covers
 * clone and long setup commands. */
const SANDBOX_SETUP_OPERATION_BUCKETS = [
  0.05, 0.1, 0.2, 0.35, 0.5, 0.75, 1, 1.5, 2.5, 5, 10, 30, 120,
];

const OBJECT_STORAGE_BACKENDS: readonly string[] = ["s3-compatible", "aws-s3", "azure-blob", "gcs"];

function safeObjectStorageBackend(backend: string): string {
  return OBJECT_STORAGE_BACKENDS.includes(backend) ? backend : "unknown";
}

/** One capture of a large workspace moves gigabytes; an unchanged one moves
 * almost nothing once its stored object is proved by version. */
const WORKSPACE_CAPTURE_TRANSFER_BYTE_BUCKETS = [
  0, 1e6, 1e7, 1e8, 5e8, 1e9, 2e9, 5e9, 1e10, 2e10, 5e10,
];

export function runtimeMetricsHooksForObservability(
  observability: Observability,
): RuntimeMetricsHooks {
  return {
    onModelCall: ({
      provider,
      outcome,
      durationSeconds,
      httpStatus,
      providerAccountRefusal,
      transportFailure,
    }) => {
      completedOperationSpan(observability, "worker.model.call", durationSeconds, {
        provider,
        outcome,
      });
      observability.incrementCounter({
        name: "opengeni_model_calls_total",
        help: "Total model calls by provider and outcome.",
        labels: {
          provider,
          outcome,
          failure_origin: failureOrigin({
            customerManaged: isCustomerManagedMetricProvider(provider),
            customerEndpoint: isCustomerEndpointMetricProvider(provider),
            outcome,
            ...(httpStatus !== undefined ? { httpStatus } : {}),
            ...(providerAccountRefusal ? { providerAccountRefusal } : {}),
            ...(transportFailure ? { transportFailure } : {}),
          }),
        },
      });
      observability.observeHistogram({
        name: "opengeni_model_call_duration_seconds",
        help: "Model call duration in seconds by provider.",
        labels: { provider },
        value: durationSeconds,
      });
    },
    onModelInvalidRequest: ({ provider, path, code }) => {
      observability.incrementCounter({
        name: "opengeni_model_invalid_requests_total",
        help: "Provider 400 invalid-request answers to model calls by request path (indices collapsed) and error code. Monitoring only.",
        labels: { provider, path, code },
      });
    },
    onSandboxCreate: ({ backend, imageSource, outcome, durationSeconds }) => {
      observability.incrementCounter({
        name: "opengeni_sandbox_creates_total",
        help: "Total sandbox create attempts by backend and outcome.",
        labels: { backend, image_source: imageSource, outcome },
      });
      observability.observeHistogram({
        name: "opengeni_sandbox_create_duration_seconds",
        help: "Sandbox create duration in seconds by backend.",
        labels: { backend, image_source: imageSource },
        value: durationSeconds,
      });
    },
    onSandboxWarmingTimeout: ({ backend, stage }) => {
      observability.incrementCounter({
        name: "opengeni_sandbox_warming_timeouts_total",
        help: "Total sandbox warming timeouts.",
        labels: { backend, stage },
      });
    },
    onSandboxReadinessReplacement: ({ backend, outcome }) => {
      observability.incrementCounter({
        name: "opengeni_sandbox_readiness_replacements_total",
        help: "Fresh sandbox command-readiness replacement decisions by backend and outcome.",
        labels: { backend, outcome },
      });
    },
    onSandboxProviderApiThrottle: ({ backend, operation }) => {
      observability.incrementCounter({
        name: "opengeni_sandbox_provider_api_throttles_total",
        help: "Total sandbox provider API throttle responses.",
        labels: { backend, operation },
      });
    },
    onSandboxTtlRenewal: ({ backend, outcome }) => {
      observability.incrementCounter({
        name: "opengeni_sandbox_ttl_renewals_total",
        help: "Total renewable sandbox provider TTL refresh attempts.",
        labels: { backend, outcome },
      });
    },
    onWorkspaceCapture: ({ backend, outcome, durationSeconds }) => {
      if (!Number.isFinite(durationSeconds) || durationSeconds < 0) return;
      const safeBackend = SandboxBackend.safeParse(backend).success ? backend : "unknown";
      completedOperationSpan(observability, "worker.workspace_capture", durationSeconds, {
        backend: safeBackend,
        outcome,
      });
      observability.observeHistogram({
        name: "opengeni_workspace_capture_duration_seconds",
        help: "Physical warm workspace capture and publication duration, including late settlement after caller timeout.",
        labels: { backend: safeBackend, outcome },
        value: durationSeconds,
      });
    },
    onSandboxSetupOperation: ({ backend, op, purpose, outcome, durationSeconds }) => {
      if (!Number.isFinite(durationSeconds) || durationSeconds < 0) return;
      const safeBackend = SandboxBackend.safeParse(backend).success ? backend : "unknown";
      const safeOp = SANDBOX_SETUP_OPERATIONS.has(op) ? op : "other";
      const safePurpose = (SANDBOX_OPERATION_PURPOSES as readonly string[]).includes(purpose)
        ? purpose
        : "other";
      completedOperationSpan(observability, "worker.sandbox_setup.operation", durationSeconds, {
        backend: safeBackend,
        outcome,
        op: safeOp,
        purpose: safePurpose,
      });
      observability.observeHistogram({
        name: "opengeni_sandbox_setup_operation_duration_seconds",
        help: "Platform setup operations on a raw provider session (lifecycle hooks, run credentials, file resources, repository skills), by purpose. Count is the number of provider round trips. outcome=not_found is a read-only probe that found no such path (an expected answer, not a failure), as in the routed per-operation metric.",
        buckets: SANDBOX_SETUP_OPERATION_BUCKETS,
        labels: { backend: safeBackend, op: safeOp, purpose: safePurpose, outcome },
        value: durationSeconds,
      });
    },
    onWorkspaceCaptureSkipped: ({ backend, reason }) => {
      const safeBackend = SandboxBackend.safeParse(backend).success ? backend : "unknown";
      const safeReason = (WORKSPACE_CAPTURE_SKIP_REASONS as readonly string[]).includes(reason)
        ? reason
        : "unknown";
      observability.incrementCounter({
        name: "opengeni_workspace_capture_skipped_total",
        help: "Due warm workspace checkpoints that could not start, by backend and fixed reason. Not-yet-due (throttled) and already-complete checkpoints are excluded.",
        labels: { backend: safeBackend, reason: safeReason },
      });
    },
    onWorkspaceArchiveObject: ({ outcome, backend }) => {
      observability.incrementCounter({
        name: "opengeni_workspace_archive_object_total",
        help: "Workspace archive object-storage put/delete outcomes.",
        labels: { outcome, backend },
      });
    },
    onWorkspaceArchiveTransfer: ({ backend, purpose, bytes }) => {
      if (!Number.isFinite(bytes) || bytes <= 0) return;
      const safePurpose = (WORKSPACE_ARCHIVE_TRANSFER_PURPOSES as readonly string[]).includes(
        purpose,
      )
        ? purpose
        : "unknown";
      observability.incrementCounter({
        name: "opengeni_workspace_archive_object_bytes_total",
        help: "Workspace archive bytes moved to or from object storage, by storage backend and purpose (upload, upload_readback, reuse_verify, restore).",
        labels: { backend: safeObjectStorageBackend(backend), purpose: safePurpose },
        amount: bytes,
      });
    },
    onWorkspaceCaptureTransfer: ({
      backend,
      operation,
      sourceReadBytes,
      storageWriteBytes,
      storageReadBytes,
    }) => {
      const safeBackend = SandboxBackend.safeParse(backend).success ? backend : "unknown";
      for (const [direction, value] of [
        ["source_read", sourceReadBytes],
        ["storage_write", storageWriteBytes],
        ["storage_read", storageReadBytes],
      ] as const) {
        if (!Number.isFinite(value) || value < 0) continue;
        observability.observeHistogram({
          name: "opengeni_workspace_capture_transfer_bytes",
          help: "Bytes one drain or warm-checkpoint workspace capture moved: read from the box (source_read), written to object storage (storage_write) and read from object storage (storage_read).",
          buckets: WORKSPACE_CAPTURE_TRANSFER_BYTE_BUCKETS,
          labels: { backend: safeBackend, operation, direction },
          value,
        });
      }
    },
    onMcpToolCall: ({ outcome, tool, durationSeconds, origin }) => {
      // Re-check the closed label set at the export boundary so a caller can
      // never turn a raw user-defined tool name into a metric series.
      const safeTool = isMcpToolMetricLabel(tool) ? tool : MCP_TOOL_METRIC_EXTERNAL_LABEL;
      // `origin`: who runs the server (platform | customer), closed here too.
      const safeOrigin = mcpServerOriginLabel(origin);
      completedOperationSpan(observability, "worker.mcp.tool_call", durationSeconds, {
        outcome,
        tool: safeTool,
      });
      observability.incrementCounter({
        ...MCP_TOOL_CALLS_METRIC,
        labels: { outcome, tool: safeTool, origin: safeOrigin },
      });
      observability.observeHistogram({
        name: "opengeni_mcp_tool_call_duration_seconds",
        help: "MCP tool-call duration in seconds by bounded structural outcome, first-party tool (other tools are 'external') and server origin (platform or customer).",
        labels: { outcome, tool: safeTool, origin: safeOrigin },
        value: durationSeconds,
      });
    },
    onMcpLifecycle: ({ phase, policy, outcome, durationSeconds, origin }) => {
      const safeOrigin = mcpServerOriginLabel(origin);
      observability.incrementCounter({
        ...MCP_LIFECYCLE_OPERATIONS_METRIC,
        labels: { phase, policy, outcome, origin: safeOrigin },
      });
      observability.observeHistogram({
        name: "opengeni_mcp_lifecycle_operation_duration_seconds",
        help: "MCP lifecycle operation duration in seconds by bounded phase, policy, outcome, and server origin (platform or customer).",
        labels: { phase, policy, outcome, origin: safeOrigin },
        value: durationSeconds,
      });
    },
    onSandboxOp: ({
      backend,
      op,
      outcome,
      code,
      infrastructure,
      healed,
      durationSeconds,
      replyBytes,
    }) => {
      observability.incrementCounter({
        name: "opengeni_machine_op_total",
        help: "Total Connected Machine control ops by op, outcome, typed fault code, and whether a failure was an infrastructure fault.",
        labels: {
          backend,
          op,
          outcome,
          code: code ?? "",
          infrastructure: outcome === "failed" ? String(infrastructure === true) : "",
        },
      });
      observability.observeHistogram({
        name: "opengeni_machine_op_duration_seconds",
        help: "Connected Machine control-op duration in seconds by op.",
        labels: { backend, op },
        value: durationSeconds,
      });
      // The healed-fault leading indicator: an op that only succeeded after a retry
      // (a blip/backpressure the transport absorbed). The doctrine: healed faults are
      // the leading indicator of the next unhealed one, so they are always recorded.
      if (healed) {
        observability.incrementCounter({
          name: "opengeni_machine_op_healed_total",
          help: "Connected Machine ops that succeeded only after ≥1 in-call retry.",
          labels: { backend, op },
        });
      }
      // The payload-wall indicator (bytes known only on a PAYLOAD_TOO_LARGE fault today).
      if (replyBytes !== undefined) {
        observability.observeHistogram({
          name: "opengeni_machine_op_reply_bytes",
          help: "Connected Machine control-op reply size in bytes (payload-wall indicator).",
          labels: { backend, op },
          value: replyBytes,
        });
      }
    },
  };
}

/**
 * Adapt the runtime's transport-agnostic `SelfhostedOpObserver` to the metrics
 * hooks: map a completed-op observation onto `onSandboxOp`, converting the wire
 * `ErrorCode` to its stable enum-name string (a bounded metric label) and the
 * duration to seconds. Wired into the selfhosted session build so every Connected
 * Machine control op meters.
 */
export function selfhostedOpObserverForMetrics(hooks: RuntimeMetricsHooks): SelfhostedOpObserver {
  return (o) => {
    hooks.onSandboxOp?.({
      backend: "selfhosted",
      op: o.op,
      outcome: o.outcome,
      healed: o.healed,
      retries: o.retries,
      durationSeconds: o.durationMs / 1000,
      ...(o.code !== undefined ? { code: errorCodeToJSON(o.code) } : {}),
      ...(o.outcome === "failed" ? { infrastructure: isInfrastructureFailure(o) } : {}),
      ...(o.replyBytes !== undefined ? { replyBytes: o.replyBytes } : {}),
    });
  };
}

/** Whether a failed op's fault class is an infrastructure fault. A semantic miss
 *  the caller asked about (`not_found`, `consent`, `fenced`, …) is not. The same
 *  set decides the `machine.op.failed` event and the metric's `infrastructure`
 *  label, so the alert and the session events agree. */
function isInfrastructureFailure(o: SelfhostedOpObservation): boolean {
  return (
    o.outcome === "failed" &&
    o.faultClass !== undefined &&
    SELFHOSTED_INFRASTRUCTURE_FAULT_CLASSES.has(o.faultClass)
  );
}

/** A session-scoped `machine.op.*` event mapped from a completed-op observation. */
export type MachineOpSessionEvent = {
  type: "machine.op.failed" | "machine.op.recovered";
  payload: {
    op: string;
    faultClass: string;
    attempts: number;
    machineId?: string;
  };
};

/** Map an observation to a `machine.op.*` session event, or null if it is not
 *  eventable. `machine.op.failed` fires ONLY for infrastructure fault classes (a
 *  semantic miss the model asked about is an outcome, not an infra fault);
 *  `machine.op.recovered` fires for a healed op (success after ≥1 retry). */
export function machineOpSessionEventFor(o: SelfhostedOpObservation): MachineOpSessionEvent | null {
  if (isInfrastructureFailure(o) && o.faultClass) {
    return {
      type: "machine.op.failed",
      payload: {
        op: o.op,
        faultClass: o.faultClass,
        attempts: o.retries,
        ...(o.machineId ? { machineId: o.machineId } : {}),
      },
    };
  }
  if (o.outcome === "ok" && o.healed) {
    return {
      type: "machine.op.recovered",
      payload: {
        op: o.op,
        faultClass: o.faultClass ?? "unknown",
        attempts: o.retries,
        ...(o.machineId ? { machineId: o.machineId } : {}),
      },
    };
  }
  return null;
}

/**
 * The Connected Machine op observer wired into a turn: it meters EVERY op (the
 * metrics sink) and BUFFERS the eventable ops (infra failures + healed recoveries)
 * as `machine.op.*` session events. The observer is SYNC (fire-and-forget), so the
 * turn drains the buffer to durable session events at a known checkpoint (turn end),
 * awaited — never an unawaited DB write inside the Temporal activity.
 */
export function makeMachineOpObserver(hooks: RuntimeMetricsHooks): {
  observer: SelfhostedOpObserver;
  drainEvents(): MachineOpSessionEvent[];
} {
  const meter = selfhostedOpObserverForMetrics(hooks);
  const buffered: MachineOpSessionEvent[] = [];
  return {
    observer: (o) => {
      meter(o);
      const event = machineOpSessionEventFor(o);
      if (event) {
        buffered.push(event);
      }
    },
    drainEvents: () => buffered.splice(0, buffered.length),
  };
}

export function turnLifecycleMetricsFor(observability: Observability): TurnLifecycleMetrics {
  const existing = turnTrackers.get(observability);
  if (existing) {
    return existing;
  }
  const tracker = new TurnLifecycleMetrics(observability);
  turnTrackers.set(observability, tracker);
  return tracker;
}

const UNPAID_SANDBOX_FLEET_STATES: readonly UnpaidSandboxFleetState[] = [
  "normal",
  "pressure",
  "daily_budget_exhausted",
];

const UNPAID_SANDBOX_FLEET_CHECKS_METRIC = {
  name: "opengeni_sandbox_unpaid_fleet_checks_total",
  help: "Sandbox reaper passes by the unpaid fleet's state (normal, fleet pressure engaged, or today's unpaid box time exhausted).",
} as const;

const MCP_LIFECYCLE_OPERATIONS_METRIC = {
  name: "opengeni_mcp_lifecycle_operations_total",
  help: "Total physical MCP lifecycle operations by bounded phase, policy, outcome, and server origin (platform or customer).",
} as const;
const MCP_TOOL_CALLS_METRIC = {
  name: "opengeni_mcp_tool_calls_total",
  help: "Total physical MCP tool calls by bounded structural outcome, first-party tool (other tools are 'external') and server origin (platform or customer).",
} as const;

export function initializeWorkerOutcomeMetrics(observability: Observability): void {
  // Every connect/close series alerts read exists from start, per origin, so
  // the first failure on a fresh worker is an increase, not a new series.
  for (const origin of MCP_SERVER_ORIGINS) {
    // The uncertain-call alerts fire on any increase, split by origin.
    observability.incrementCounter({
      ...MCP_TOOL_CALLS_METRIC,
      labels: { outcome: "outcome_uncertain", tool: MCP_TOOL_METRIC_EXTERNAL_LABEL, origin },
      amount: 0,
    });
    for (const policy of MCP_LIFECYCLE_POLICIES) {
      for (const outcome of MCP_LIFECYCLE_OUTCOMES) {
        observability.incrementCounter({
          ...MCP_LIFECYCLE_OPERATIONS_METRIC,
          labels: { phase: "connect", policy, outcome, origin },
          amount: 0,
        });
      }
      for (const outcome of ["completed", "failed"] as const) {
        observability.incrementCounter({
          ...MCP_LIFECYCLE_OPERATIONS_METRIC,
          labels: { phase: "close", policy, outcome, origin },
          amount: 0,
        });
      }
    }
  }
  for (const outcome of TURN_OUTCOMES) {
    observability.incrementCounter({
      name: "opengeni_turns_total",
      help: "Total agent turns by terminal outcome.",
      labels: { outcome, failure_origin: failureOrigin({ customerManaged: false, outcome }) },
      amount: 0,
    });
  }
  for (const cause of TURN_RECOVERY_CAUSES) {
    observability.incrementCounter({ ...TURN_RECOVERIES_METRIC, labels: { cause }, amount: 0 });
  }
  // Every unpaid fleet state exists from start, so an alert on its increase
  // fires on the first pass in that state.
  for (const state of UNPAID_SANDBOX_FLEET_STATES) {
    observability.incrementCounter({
      ...UNPAID_SANDBOX_FLEET_CHECKS_METRIC,
      labels: { state },
      amount: 0,
    });
  }
  observability.incrementCounter({
    name: "opengeni_turns_total",
    help: "Total agent turns by terminal outcome.",
    labels: { outcome: "failed", failure_origin: "customer_provider" },
    amount: 0,
  });
  observability.incrementCounter({
    name: "opengeni_turns_total",
    help: "Total agent turns by terminal outcome.",
    labels: { outcome: "failed", failure_origin: "customer_plan" },
    amount: 0,
  });
  observability.incrementCounter({
    name: "opengeni_turns_total",
    help: "Total agent turns by terminal outcome.",
    labels: { outcome: "failed", failure_origin: "customer_tool_server" },
    amount: 0,
  });
  for (const outcome of WORKER_DEATH_RECOVERY_OUTCOMES) {
    for (const timeoutType of WORKER_DEATH_TIMEOUT_TYPES) {
      observability.incrementCounter({
        name: "opengeni_turn_worker_death_recoveries_total",
        help: "Total durable same-turn worker-death recovery outcomes.",
        labels: { outcome, timeout_type: timeoutType },
        amount: 0,
      });
    }
  }
}

/**
 * Publish every bounded compaction lifecycle series before the first event.
 * The zero counters make the closed trigger catalog explicit before a scrape.
 * Alerting uses the separate durable control-worker projection below; these
 * process-local counters are lifecycle-rate diagnostics only.
 */
export function initializeContextCompactionMetrics(observability: Observability): void {
  if (initializedContextCompactionMetrics.has(observability)) return;
  for (const trigger of CONTEXT_COMPACTION_TRIGGERS) {
    observability.incrementCounter({
      ...CONTEXT_COMPACTION_STARTS_METRIC,
      labels: { trigger },
      amount: 0,
    });
    observability.incrementCounter({
      ...CONTEXT_COMPACTIONS_METRIC,
      labels: { trigger },
      amount: 0,
    });
  }
  initializedContextCompactionMetrics.add(observability);
}

export function recordWorkerDeathRecoveryMetrics(
  observability: Observability,
  input: {
    outcome: WorkerDeathRecoveryOutcome;
    timeoutType: "HEARTBEAT" | "SCHEDULE_TO_START";
  },
): void {
  const turnOutcome: TurnOutcome = input.outcome === "exhausted" ? "failed" : "recovering";
  observability.incrementCounter({
    name: "opengeni_turn_worker_death_recoveries_total",
    help: "Total durable same-turn worker-death recovery outcomes.",
    labels: {
      outcome: input.outcome,
      timeout_type: input.timeoutType.toLowerCase(),
    },
  });
  // The turn process that owned this attempt is gone, so its process-local
  // lifecycle tracker cannot publish the outcome. Record it from the fenced
  // control activity only after the durable recovery transaction wins.
  observability.incrementCounter({
    name: "opengeni_turns_total",
    help: "Total agent turns by terminal outcome.",
    labels: {
      outcome: turnOutcome,
      failure_origin: failureOrigin({ customerManaged: false, outcome: turnOutcome }),
    },
  });
  if (turnOutcome === "recovering") {
    observability.incrementCounter({ ...TURN_RECOVERIES_METRIC, labels: { cause: "worker" } });
  }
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

export function modelRequestLifecycleMetricsFor(
  observability: Observability,
): ModelRequestLifecycleMetrics {
  const existing = modelRequestTrackers.get(observability);
  if (existing) return existing;
  const tracker = new ModelRequestLifecycleMetrics(observability);
  modelRequestTrackers.set(observability, tracker);
  return tracker;
}

export class ModelRequestLifecycleMetrics {
  private readonly requests = new Map<
    string,
    { provider: string; startedAt: number; lastEventAt: number }
  >();
  private readonly providers = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly observability: Observability,
    private readonly options: {
      now?: () => number;
      refreshIntervalMs?: number;
    } = {},
  ) {}

  start(key: string, provider: string): void {
    const now = this.now();
    this.providers.add(provider);
    this.requests.set(key, { provider, startedAt: now, lastEventAt: now });
    this.ensureTimer();
    this.refreshGauges();
  }

  event(key: string, interEventGapMs?: number): void {
    const request = this.requests.get(key);
    if (!request) return;
    request.lastEventAt = this.now();
    this.observability.incrementCounter({
      name: "opengeni_model_request_stream_events_total",
      help: "Complete, valid provider SSE data events by provider.",
      labels: { provider: request.provider },
    });
    if (interEventGapMs !== undefined) {
      this.observability.observeHistogram({
        name: "opengeni_model_request_stream_event_gap_seconds",
        help: "Seconds between complete, valid provider SSE data events.",
        buckets: MODEL_REQUEST_PHASE_BUCKETS,
        labels: { provider: request.provider },
        value: Math.max(0, interEventGapMs / 1000),
      });
    }
  }

  finish(key: string): void {
    this.requests.delete(key);
    this.refreshGauges();
    if (this.requests.size === 0) this.stopTimer();
  }

  refreshGauges(): void {
    const now = this.now();
    for (const provider of this.providers) {
      const active = [...this.requests.values()].filter((request) => request.provider === provider);
      this.observability.setGauge({
        name: "opengeni_model_requests_inflight",
        help: "Current in-flight provider model requests in this worker process.",
        labels: { provider },
        value: active.length,
      });
      this.observability.setGauge({
        name: "opengeni_model_request_oldest_no_event_age_seconds",
        help: "Seconds since the least recently progressing in-flight provider request received a valid SSE event.",
        labels: { provider },
        value:
          active.length === 0
            ? 0
            : Math.max(0, (now - Math.min(...active.map((request) => request.lastEventAt))) / 1000),
      });
    }
  }

  stop(): void {
    this.requests.clear();
    this.refreshGauges();
    this.stopTimer();
  }

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.refreshGauges(), this.options.refreshIntervalMs ?? 15_000);
    this.timer.unref?.();
  }

  private stopTimer(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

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

export function recordSessionRecoveryBacklogGauges(
  observability: Observability,
  backlog: SessionRecoveryBacklog,
): void {
  for (const state of ["quiescence_missing", "projection_stale"] as const) {
    const summary = backlog[state];
    observability.setGauge({
      name: "opengeni_session_recovery_backlog",
      help: "Current durable recovering-session obligations with no active attempt, by bounded reconciliation state. Includes sessions legitimately sleeping in their recorded recovery backoff.",
      labels: { state },
      value: nonnegativeFinite(summary.count),
    });
    observability.setGauge({
      name: "opengeni_session_recovery_scheduled",
      help: "Durable recovering sessions still inside the recovery backoff (provider Retry-After or connectivity pacing) their recovery request recorded, by bounded reconciliation state.",
      labels: { state },
      value: nonnegativeFinite(summary.scheduled),
    });
    observability.setGauge({
      name: "opengeni_session_recovery_oldest_overdue_seconds",
      help: "Seconds the single oldest durable recovering session with no active attempt has been past its recovery due time, by bounded reconciliation state; 0 when none is overdue.",
      labels: { state },
      value: nonnegativeFinite(summary.oldestOverdueSeconds),
    });
  }
}

/** How often the control worker re-reads the durable recovery aggregate. */
export const SESSION_RECOVERY_MONITOR_INTERVAL_MS = 60_000;

export function startSessionRecoveryMonitor(input: {
  observability: Observability;
  read: () => Promise<SessionRecoveryBacklog>;
  intervalMs?: number;
  now?: () => number;
}): { close: () => Promise<void> } {
  const intervalMs = input.intervalMs ?? SESSION_RECOVERY_MONITOR_INTERVAL_MS;
  const now = input.now ?? Date.now;
  const startedAt = now();
  let lastSuccessAt: number | null = null;
  let lastReadSucceeded = false;
  let stopped = false;
  let running: Promise<void> | null = null;
  const recordStatus = () => {
    const observedAt = now();
    const successAgeMs = observedAt - (lastSuccessAt ?? startedAt);
    const set = (name: string, help: string, value: number) =>
      input.observability.setGauge({ name, help, value });
    set(
      "opengeni_session_recovery_monitor_last_read_success",
      "Whether the latest durable session-recovery aggregate read completed successfully.",
      lastReadSucceeded ? 1 : 0,
    );
    set(
      "opengeni_session_recovery_monitor_last_success_timestamp_seconds",
      "Unix timestamp of the latest successful durable session-recovery aggregate read, or zero before one succeeds.",
      lastSuccessAt === null ? 0 : lastSuccessAt / 1_000,
    );
    set(
      "opengeni_session_recovery_monitor_fresh",
      "Whether durable session-recovery backlog gauges have a successful read within three monitor intervals.",
      lastReadSucceeded && lastSuccessAt !== null && successAgeMs <= intervalMs * 3 ? 1 : 0,
    );
  };
  const refresh = () => {
    recordStatus();
    if (stopped || running) return;
    running = input
      .read()
      .then((backlog) => {
        recordSessionRecoveryBacklogGauges(input.observability, backlog);
        lastSuccessAt = now();
        lastReadSucceeded = true;
        recordStatus();
      })
      .catch((error) => {
        lastReadSucceeded = false;
        recordStatus();
        input.observability.warn("session recovery monitor: durable aggregate read failed", {
          error: errorMessage(error),
        });
      })
      .finally(() => {
        running = null;
      });
  };
  refresh();
  const timer = setInterval(refresh, intervalMs);
  timer.unref?.();
  return {
    close: async () => {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}

export function recordContextCompactionPendingGauges(
  observability: Observability,
  summary: ContextCompactionPendingSummary,
  nowMs = Date.now(),
): void {
  const oldestStartedAtMs = summary.oldestStartedAt?.getTime();
  const oldestPendingAgeSeconds =
    oldestStartedAtMs === undefined || !Number.isFinite(oldestStartedAtMs)
      ? 0
      : Math.max(0, (nowMs - oldestStartedAtMs) / 1_000);
  observability.setGauge({
    name: "opengeni_context_compaction_pending",
    help: "Current exact active attempts whose latest automatic compaction landmark is still started.",
    value: nonnegativeFinite(summary.pendingCount),
  });
  observability.setGauge({
    name: "opengeni_context_compaction_oldest_pending_age_seconds",
    help: "Age in seconds of the oldest durably pending automatic compaction, or zero when none are pending.",
    value: oldestPendingAgeSeconds,
  });
}

export function startContextCompactionPendingMonitor(input: {
  observability: Observability;
  read: () => Promise<ContextCompactionPendingSummary>;
  intervalMs?: number;
  now?: () => number;
}): { close: () => Promise<void> } {
  const intervalMs = input.intervalMs ?? 60_000;
  const now = input.now ?? Date.now;
  const startedAt = now();
  let lastSuccessAt: number | null = null;
  let lastReadSucceeded = false;
  let stopped = false;
  let running: Promise<void> | null = null;
  const recordStatus = () => {
    const observedAt = now();
    const successAgeMs = observedAt - (lastSuccessAt ?? startedAt);
    const set = (name: string, help: string, value: number) =>
      input.observability.setGauge({ name, help, value });
    set(
      "opengeni_context_compaction_monitor_last_read_success",
      "Whether the latest durable context-compaction aggregate read completed successfully.",
      lastReadSucceeded ? 1 : 0,
    );
    set(
      "opengeni_context_compaction_monitor_last_success_timestamp_seconds",
      "Unix timestamp of the latest successful durable context-compaction aggregate read, or zero before one succeeds.",
      lastSuccessAt === null ? 0 : lastSuccessAt / 1_000,
    );
    set(
      "opengeni_context_compaction_monitor_fresh",
      "Whether durable context-compaction pending gauges have a successful read within three monitor intervals.",
      lastReadSucceeded && lastSuccessAt !== null && successAgeMs <= intervalMs * 3 ? 1 : 0,
    );
  };
  const refresh = () => {
    recordStatus();
    if (stopped || running) return;
    running = input
      .read()
      .then((summary) => {
        recordContextCompactionPendingGauges(input.observability, summary, now());
        lastSuccessAt = now();
        lastReadSucceeded = true;
        recordStatus();
      })
      .catch((error) => {
        lastReadSucceeded = false;
        recordStatus();
        input.observability.warn("context compaction monitor: durable aggregate read failed", {
          error: errorMessage(error),
        });
      })
      .finally(() => {
        running = null;
      });
  };
  refresh();
  const timer = setInterval(refresh, intervalMs);
  timer.unref?.();
  return {
    close: async () => {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}

export function recordSandboxLeaseGauges(
  observability: Observability,
  counts: Partial<Record<SandboxLeaseLiveness, number>>,
): void {
  for (const liveness of ["cold", "warming", "warm", "draining"] as const) {
    observability.setGauge({
      name: "opengeni_sandbox_leases",
      help: "Current sandbox leases by liveness state.",
      labels: { liveness },
      value: counts[liveness] ?? 0,
    });
  }
}

export const SANDBOX_INVENTORY_PROJECTION_DOMAINS = [
  "leases",
  "checkpoint_artifacts",
  "recovery_observations",
  "rotation_backlog",
  "retained_processes",
  "expired_drains",
  "modal_provider",
  "interaction_idle",
  "checkpoint_staleness",
] as const;

export type SandboxInventoryProjectionDomain =
  (typeof SANDBOX_INVENTORY_PROJECTION_DOMAINS)[number];

export function recordSandboxInventoryProjectionSuccess(
  observability: Observability,
  domain: SandboxInventoryProjectionDomain,
  timestampSeconds = Date.now() / 1_000,
): void {
  observability.setGauge({
    name: "opengeni_sandbox_inventory_refresh_timestamp_seconds",
    help: "Unix timestamp of the last complete successful sandbox inventory projection by domain.",
    labels: { domain },
    value: timestampSeconds,
  });
}

export function recordSandboxInventoryProjectionFailure(
  observability: Observability,
  domain: SandboxInventoryProjectionDomain,
): void {
  observability.incrementCounter({
    name: "opengeni_sandbox_inventory_refresh_failures_total",
    help: "Failed sandbox inventory projection refreshes by domain.",
    labels: { domain },
  });
}

export function recordCreditBalanceGauges(
  observability: Observability,
  balances: CreditBalanceGauge[],
): void {
  const previous = creditBalanceGaugeAccounts.get(observability) ?? new Set<string>();
  const current = new Set<string>();
  for (const balance of balances) {
    current.add(balance.accountId);
    observability.setGauge({
      name: "opengeni_credit_balance_micros",
      help: "Current credit balance in micros by account.",
      labels: { account_id: balance.accountId },
      value: balance.balanceMicros,
    });
  }
  for (const accountId of previous) {
    if (!current.has(accountId)) {
      observability.setGauge({
        name: "opengeni_credit_balance_micros",
        help: "Current credit balance in micros by account.",
        labels: { account_id: accountId },
        value: 0,
      });
    }
  }
  creditBalanceGaugeAccounts.set(observability, current);
}

/**
 * The latest sampled consistency check of the per-account ledger totals that
 * balance reads use: how many sampled accounts differ from a recount of their
 * ledger. Anything above zero is drift and is also logged with the accounts.
 */
export function recordCreditLedgerTotalsCheck(
  observability: Observability,
  check: { checked: number; mismatchedAccountIds: string[] },
): void {
  observability.setGauge({
    name: "opengeni_credit_ledger_totals_mismatched_accounts",
    help: "Sampled accounts whose kept credit ledger totals differ from a ledger recount.",
    value: check.mismatchedAccountIds.length,
  });
  if (check.mismatchedAccountIds.length > 0) {
    observability.warn("credit ledger totals differ from the ledger", {
      checked: check.checked,
      accountIds: check.mismatchedAccountIds.join(","),
    });
  }
}

export function recordSessionTurnCreditTotalsCheck(
  observability: Observability,
  /** Null when the check failed: both gauges read -1, never "no drift". */
  check: { checked: number; skipped?: number; mismatchedTurnIds: string[] } | null,
): void {
  // Mismatched 0 with checked 0 means nothing was compared, not "no drift".
  observability.setGauge({
    name: "opengeni_session_turn_credit_totals_checked_turns",
    help: "Sampled turns whose kept credit totals were compared with a full recount; -1 when the check failed.",
    value: check ? check.checked : -1,
  });
  observability.setGauge({
    name: "opengeni_session_turn_credit_totals_skipped_turns",
    help: "Sampled kept turns left out of the full recount because they have too many calls; -1 when the check failed.",
    value: check ? (check.skipped ?? 0) : -1,
  });
  observability.setGauge({
    name: "opengeni_session_turn_credit_totals_mismatched_turns",
    help: "Sampled turns whose kept credit totals give a different usage than a full recount; -1 when the check failed.",
    value: check ? check.mismatchedTurnIds.length : -1,
  });
  if (check && check.mismatchedTurnIds.length > 0) {
    observability.warn("session turn credit totals differ from a full recount", {
      checked: check.checked,
      turnIds: check.mismatchedTurnIds.join(","),
    });
  }
}

/** Up to `count` distinct ids chosen uniformly at random (partial Fisher-Yates). */
export function sampleAccountIds(
  accountIds: readonly string[],
  count: number,
  random: () => number = Math.random,
): string[] {
  const pool = [...accountIds];
  const size = Math.min(count, pool.length);
  for (let index = 0; index < size; index += 1) {
    const pick = index + Math.floor(random() * (pool.length - index));
    [pool[index], pool[pick]] = [pool[pick]!, pool[index]!];
  }
  return pool.slice(0, size);
}

/**
 * Distinct managed people with authenticated browser activity in each fixed
 * window (migration 0565 presence). Every control worker publishes the same
 * global value, so dashboards must aggregate with `max()` across pods, never
 * `sum()`. API keys, services and embedded hosts are never counted.
 */
export function recordActiveUserGauges(
  observability: Observability,
  counts: Record<ActiveUserWindow, number>,
): void {
  for (const window of ACTIVE_USER_WINDOWS) {
    observability.setGauge({
      name: "opengeni_active_users",
      help: "Distinct managed users with authenticated activity within the window (global; use max across pods).",
      labels: { window },
      value: counts[window],
    });
  }
}

/**
 * Positive credit grants observed by the ledger trigger since migration 0565,
 * by closed class. These are cumulative database totals published as gauges by
 * every control worker: aggregate with `max()` across pods, then subtract the
 * same expression `offset` by the window. A per-pod `increase()` sees only one
 * pod's lifetime and undercounts across control-worker restarts.
 * Counting in the database covers the grants no application process writes:
 * the verified-signup trial grant (a setup trigger) and operator grants.
 */
export function recordCreditGrantGauges(
  observability: Observability,
  totals: CreditGrantTotals,
): void {
  for (const grantClass of CREDIT_GRANT_CLASSES) {
    const total = totals[grantClass];
    observability.setGauge({
      name: "opengeni_credit_grants_total",
      help: "Positive credit grants observed in the ledger since migration 0565, by grant class (global cumulative; use max across pods).",
      labels: { grant_class: grantClass },
      value: total.count,
    });
    observability.setGauge({
      name: "opengeni_credit_granted_micros_total",
      help: "Credit micros granted in the ledger since migration 0565, by grant class (global cumulative; use max across pods).",
      labels: { grant_class: grantClass },
      value: total.micros,
    });
  }
}

/**
 * The deployment-level runtime switch for the one-time verified signup trial
 * credit (migration 0521): 1 while it allows grants, 0 when an operator has
 * disabled it or no revision exists. A grant also needs the API's
 * OPENGENI_VERIFIED_SIGNUP_TRIAL_CREDITS_ENABLED master opt-in, which
 * {@link recordVerifiedSignupTrialDeploymentFlagGauge} reports separately.
 */
export function recordVerifiedSignupTrialSwitchGauge(
  observability: Observability,
  grantsEnabled: boolean,
): void {
  observability.setGauge({
    name: "opengeni_verified_signup_trial_credits_runtime_enabled",
    help: "Whether the runtime switch allows new verified signup trial credit grants (1) or blocks them (0).",
    value: grantsEnabled ? 1 : 0,
  });
}

/**
 * The deployment-level runtime switch for new managed account sign-ups
 * (migration 0585): 1 while it allows new accounts (also when no revision
 * exists), 0 when an operator has paused them. The API additionally honours
 * its OPENGENI_MANAGED_AUTH_NEW_SIGNUPS_ENABLED ceiling, which this gauge does
 * not see; `GET /v1/config/client` reports the combined decision.
 */
export function recordManagedAuthNewSignupsSwitchGauge(
  observability: Observability,
  signupsEnabled: boolean,
): void {
  observability.setGauge({
    name: "opengeni_managed_auth_new_signups_runtime_enabled",
    help: "Whether the runtime switch allows new managed account sign-ups (1) or has paused them (0).",
    value: signupsEnabled ? 1 : 0,
  });
}

/**
 * The OPENGENI_VERIFIED_SIGNUP_TRIAL_CREDITS_ENABLED master opt-in as this
 * worker's configuration sees it. The API reads the same shared setting; new
 * grants happen only while this gauge and the runtime switch gauge are both 1.
 */
export function recordVerifiedSignupTrialDeploymentFlagGauge(
  observability: Observability,
  enabled: boolean,
): void {
  observability.setGauge({
    name: "opengeni_verified_signup_trial_credits_deployment_enabled",
    help: "Whether the OPENGENI_VERIFIED_SIGNUP_TRIAL_CREDITS_ENABLED master opt-in is on (1) or off (0) in this deployment's configuration.",
    value: enabled ? 1 : 0,
  });
}

/**
 * Provider-side Modal inventory reconciled against live leases by the orphan
 * sweep: `running` = every running box in the app, `unleased` = running boxes
 * no live lease protects (orphans, counted before termination), and
 * `lease_missing_instance` = warm leases whose exact provider instance is no
 * longer running (zombies).
 */
export function recordModalSandboxInventoryGauges(
  observability: Observability,
  inventory: { running: number; unleased: number; liveLeaseInstancesMissing: number },
): void {
  const states = {
    running: inventory.running,
    unleased: inventory.unleased,
    lease_missing_instance: inventory.liveLeaseInstancesMissing,
  };
  for (const [state, value] of Object.entries(states)) {
    observability.setGauge({
      name: "opengeni_modal_sandbox_inventory",
      help: "Running Modal sandboxes reconciled against live sandbox leases by the orphan sweep.",
      labels: { state },
      value: Math.max(0, value),
    });
  }
}

/** Warm leases held only by Browser/Computer interaction holders, by time since
 * the newest interaction activity. Such boxes never drain on their own until the
 * interaction session ends or the provider deadline. */
export function recordInteractionOnlyLeaseGauges(
  observability: Observability,
  counts: Record<string, number>,
): void {
  for (const [idleBucket, value] of Object.entries(counts)) {
    observability.setGauge({
      name: "opengeni_sandbox_leases_interaction_only",
      help: "Warm sandbox leases held only by Browser/Computer sessions, by time since last interaction activity.",
      labels: { idle_bucket: idleBucket },
      value: Math.max(0, value),
    });
  }
}

/** Why a Knowledge indexing pass stopped claiming rounds. */
export const KNOWLEDGE_INDEX_PASS_ENDS = [
  /** A claim found nothing due. */
  "drained",
  /** The pass's time budget ran out with work still due. */
  "budget",
  /** The chunk rate allows no further full request within the pass's time budget. */
  "rate_limit",
  /** A round embedded nothing: every claimed job was waiting or unavailable. */
  "no_progress",
  /** An embedding request failed; the next pass tries again. */
  "provider_failure",
  /** The activity was cancelled: worker shutdown or its timeout. */
  "cancelled",
  /** The pass reached its hard stop, inside the activity timeout, usually mid-round. */
  "hard_stop",
] as const;
export type KnowledgeIndexPassEnd = (typeof KNOWLEDGE_INDEX_PASS_ENDS)[number];
export const KNOWLEDGE_INDEX_JOB_OUTCOMES = [
  "completed",
  "advanced",
  "deferred",
  "unavailable",
  "released",
] as const;
export type KnowledgeIndexJobOutcome = (typeof KNOWLEDGE_INDEX_JOB_OUTCOMES)[number];

const KNOWLEDGE_INDEX_CHUNKS_METRIC = {
  name: "opengeni_knowledge_index_chunks_embedded_total",
  help: "Knowledge chunks embedded and stored in the vector index.",
} as const;
const KNOWLEDGE_INDEX_JOBS_METRIC = {
  name: "opengeni_knowledge_index_jobs_total",
  help: "Knowledge index job claims by what happened to the claim: completed (the entry's index is ready), advanced (a batch was stored and more remains), deferred (waiting for funding, review, a limit, an EU route or a retry), unavailable (the entry no longer needs this index) or released (given back unfinished, due at once, because the pass was cancelled or reached its hard stop).",
} as const;
const KNOWLEDGE_INDEX_PASSES_METRIC = {
  name: "opengeni_knowledge_index_passes_total",
  help: "Knowledge indexing passes by why they stopped: drained (nothing due), budget (time budget spent with work still due), rate_limit (the configured chunk rate allows no further full request within the time budget), no_progress (a round embedded nothing), provider_failure (an embedding request failed), cancelled (worker shutdown or activity timeout) or hard_stop (the pass reached its hard stop, 30 seconds before the activity timeout, usually with a round still sending).",
} as const;

/** The metric surface the Knowledge indexing pass uses. */
export type KnowledgeIndexMetrics = {
  chunksEmbedded(count: number): void;
  jobs(outcome: KnowledgeIndexJobOutcome, count: number): void;
  /** The longest any job of one claim had been due; 0 when nothing was due. */
  oldestDueWait(seconds: number): void;
  passEnded(end: KnowledgeIndexPassEnd): void;
};

/**
 * Content-free Knowledge indexing metrics. Labels are closed sets; no
 * organization, workspace, entry or revision is ever a label, and no text,
 * model name or provider message is recorded.
 */
export function knowledgeIndexMetricsFor(
  observability: Pick<Observability, "incrementCounter" | "setGauge">,
): KnowledgeIndexMetrics {
  return {
    chunksEmbedded: (count) => {
      if (count > 0)
        observability.incrementCounter({ ...KNOWLEDGE_INDEX_CHUNKS_METRIC, amount: count });
    },
    jobs: (outcome, count) => {
      if (count > 0)
        observability.incrementCounter({
          ...KNOWLEDGE_INDEX_JOBS_METRIC,
          labels: { outcome },
          amount: count,
        });
    },
    oldestDueWait: (seconds) =>
      observability.setGauge({
        name: "opengeni_knowledge_index_oldest_due_wait_seconds",
        help: "How long the oldest due Knowledge index job had been due at the latest claim; 0 when that claim found nothing due. Every claim takes the oldest due job, so this is the age of the due backlog while a pass runs. Entries waiting for a rebuild after an embedding model change are not counted.",
        value: Math.max(0, seconds),
      }),
    passEnded: (ended) =>
      observability.incrementCounter({ ...KNOWLEDGE_INDEX_PASSES_METRIC, labels: { ended } }),
  };
}

/** Publish every Knowledge indexing counter at zero, so the first event on a
 * fresh worker is an increase and not a new series. */
export function initializeKnowledgeIndexMetrics(
  observability: Pick<Observability, "incrementCounter">,
): void {
  observability.incrementCounter({ ...KNOWLEDGE_INDEX_CHUNKS_METRIC, amount: 0 });
  for (const outcome of KNOWLEDGE_INDEX_JOB_OUTCOMES) {
    observability.incrementCounter({
      ...KNOWLEDGE_INDEX_JOBS_METRIC,
      labels: { outcome },
      amount: 0,
    });
  }
  for (const ended of KNOWLEDGE_INDEX_PASS_ENDS) {
    observability.incrementCounter({
      ...KNOWLEDGE_INDEX_PASSES_METRIC,
      labels: { ended },
      amount: 0,
    });
  }
}

/**
 * Whether any Knowledge index job is due, from the read-only check the
 * maintenance cadence runs every period. Unlike the pass's own metrics it is
 * refreshed between passes, so due work that no pass is picking up shows. A
 * deployment without an embedding credential never runs the check.
 */
export function recordKnowledgeIndexDueGauge(
  observability: Pick<Observability, "setGauge">,
  due: boolean,
): void {
  observability.setGauge({
    name: "opengeni_knowledge_index_due",
    help: "1 when at least one Knowledge index job was due at the latest maintenance check, otherwise 0. Not a count of due jobs.",
    value: due ? 1 : 0,
  });
}

export function recordSandboxOrphansTerminated(observability: Observability, count: number): void {
  if (count <= 0) {
    return;
  }
  observability.incrementCounter({
    name: "opengeni_sandbox_orphans_terminated_total",
    help: "Total provider-side orphan sandboxes terminated by defensive sweeps.",
    amount: count,
  });
}

/** A provider orphan sweep that failed. `response_too_large` means the
 * provider's sandbox list passed the compute control answer bound, so orphans
 * are not being cleaned up until the list shrinks or is paged. The last
 * failure's time is also kept as a gauge, so an alert sees a failure however
 * the worker restarts around it. */
export function recordSandboxOrphanSweepFailure(
  observability: Observability,
  provider: "modal" | "compute",
  error: unknown,
  now: number = Date.now(),
): void {
  const kind =
    error && typeof error === "object" && "kind" in error
      ? (error as { kind: unknown }).kind
      : null;
  const labels = {
    provider,
    reason: kind === "response_too_large" ? "response_too_large" : "error",
  };
  observability.incrementCounter({
    name: "opengeni_sandbox_orphan_sweep_failures_total",
    help: "Failed provider-side orphan sandbox sweeps by provider and reason.",
    labels,
  });
  observability.setGauge({
    name: "opengeni_sandbox_orphan_sweep_last_failure_timestamp_seconds",
    help: "Unix timestamp of the latest failed provider-side orphan sandbox sweep, by provider and reason.",
    labels,
    value: now / 1_000,
  });
}

export type SandboxCheckpointArtifactMetricState =
  | "candidate"
  | "current"
  | "previous"
  | "delete_pending"
  | "deleting"
  | "delete_failed"
  | "delete_fenced"
  | "delete_reserved"
  | "deleted";

export function recordSandboxCheckpointArtifactGauges(
  observability: Observability,
  counts: Record<SandboxCheckpointArtifactMetricState, number>,
): void {
  for (const state of [
    "candidate",
    "current",
    "previous",
    "delete_pending",
    "deleting",
    "delete_failed",
    "delete_fenced",
    "delete_reserved",
    "deleted",
  ] as const) {
    observability.setGauge({
      name: "opengeni_sandbox_checkpoint_artifacts",
      help: "Current durable provider checkpoint artifacts by lifecycle state.",
      labels: { state },
      value: counts[state],
    });
  }
}

export type SandboxCheckpointArtifactOutcome =
  | "legacy_adopted"
  | "claimed"
  | "deleted"
  | "delete_failed"
  | "delete_refused"
  | "tombstone_pruned";

export function recordSandboxCheckpointArtifactOutcome(
  observability: Observability,
  outcome: SandboxCheckpointArtifactOutcome,
  count = 1,
): void {
  if (count <= 0) return;
  observability.incrementCounter({
    name: "opengeni_sandbox_checkpoint_artifact_operations_total",
    help: "Durable provider checkpoint artifact operations by fixed outcome.",
    labels: { outcome },
    amount: count,
  });
}

export function recordSandboxDeadlineRotationsRequested(
  observability: Observability,
  count: number,
): void {
  if (count <= 0) return;
  observability.incrementCounter({
    name: "opengeni_sandbox_deadline_rotations_requested_total",
    help: "Total finite-lifetime sandbox rotations requested before provider deadline.",
    amount: count,
  });
}

export type SandboxArchiveRetirementOutcome =
  | "quarantined"
  | "deleted"
  | "delete_failed"
  | "released_referenced"
  | "referenced_while_deleting"
  | "unsupported"
  | "unavailable";

/**
 * Workspace archive retirement by fixed outcome. `released_referenced` and
 * `referenced_while_deleting` count quarantined keys that became referenced
 * again; they are expected to stay at zero.
 */
export function recordSandboxArchiveRetirementOutcome(
  observability: Observability,
  outcome: SandboxArchiveRetirementOutcome,
  count = 1,
): void {
  if (count <= 0) return;
  observability.incrementCounter({
    name: "opengeni_sandbox_archive_retirement_operations_total",
    help: "Workspace archive retirement operations by fixed outcome; released_referenced and referenced_while_deleting are safety signals expected to stay at zero.",
    labels: { outcome },
    amount: count,
  });
}

/** The retirement ledger's totals by state, and what enforce would delete now. */
export function recordSandboxArchiveRetirementGauges(
  observability: Observability,
  summary: {
    states: Partial<Record<string, { objects: number; bytes: number }>>;
    deletableNow: { objects: number; bytes: number };
  },
): void {
  for (const state of ["quarantined", "deleting", "deleted", "delete_failed"] as const) {
    const totals = summary.states[state];
    observability.setGauge({
      name: "opengeni_sandbox_archive_retirement_objects",
      help: "Workspace archive objects in the retirement ledger by state.",
      labels: { state },
      value: nonnegativeFinite(totals?.objects ?? 0),
    });
    observability.setGauge({
      name: "opengeni_sandbox_archive_retirement_bytes",
      help: "Bytes of workspace archive objects in the retirement ledger by state.",
      labels: { state },
      value: nonnegativeFinite(totals?.bytes ?? 0),
    });
  }
  observability.setGauge({
    name: "opengeni_sandbox_archive_retirement_deletable_objects",
    help: "Quarantined workspace archive objects whose quarantine has ended: what enforce mode would delete now.",
    value: nonnegativeFinite(summary.deletableNow.objects),
  });
  observability.setGauge({
    name: "opengeni_sandbox_archive_retirement_deletable_bytes",
    help: "Bytes of quarantined workspace archive objects whose quarantine has ended.",
    value: nonnegativeFinite(summary.deletableNow.bytes),
  });
}

/**
 * What the last complete listing of `sandbox-archives/v1/` found, by state
 * (the states add up to every listed object) and, for unreferenced objects,
 * by why nothing names their sandbox group. Published once per completed
 * listing cycle while retirement is in preview or enforce; the timestamp says
 * when, so an alert can tell stale values from a quiet prefix.
 */
export function recordSandboxArchiveStorageGauges(
  observability: Observability,
  storage: {
    states: Record<string, { objects: number; bytes: number }>;
    unreferencedByCause: Record<string, { objects: number; bytes: number }>;
  },
  listedAtMs: number,
): void {
  for (const [state, totals] of Object.entries(storage.states)) {
    observability.setGauge({
      name: "opengeni_sandbox_archive_storage_objects",
      help: "Workspace archive objects under sandbox-archives/v1/ at the last complete listing, by state (referenced, busy, too_young, unreferenced, ignored).",
      labels: { state },
      value: nonnegativeFinite(totals.objects),
    });
    observability.setGauge({
      name: "opengeni_sandbox_archive_storage_bytes",
      help: "Bytes of workspace archive objects under sandbox-archives/v1/ at the last complete listing, by state.",
      labels: { state },
      value: nonnegativeFinite(totals.bytes),
    });
  }
  for (const [cause, totals] of Object.entries(storage.unreferencedByCause)) {
    observability.setGauge({
      name: "opengeni_sandbox_archive_storage_unreferenced_objects",
      help: "Unreferenced workspace archive objects at the last complete listing, by why nothing names their sandbox group (superseded, deleted_chat, archived_chat, live_chat, no_chat).",
      labels: { cause },
      value: nonnegativeFinite(totals.objects),
    });
    observability.setGauge({
      name: "opengeni_sandbox_archive_storage_unreferenced_bytes",
      help: "Bytes of unreferenced workspace archive objects at the last complete listing, by cause.",
      labels: { cause },
      value: nonnegativeFinite(totals.bytes),
    });
  }
  observability.setGauge({
    name: "opengeni_sandbox_archive_storage_listed_timestamp_seconds",
    help: "When the last complete listing of sandbox-archives/v1/ finished, in Unix seconds.",
    value: nonnegativeFinite(Math.floor(listedAtMs / 1000)),
  });
}

/** Fixed outcomes of legacy retained-command containment: per-candidate
 * enrollment inspection, then the enrolled drain's exact cold commit. */
export const SANDBOX_COMMAND_CONTAINMENT_OUTCOMES = [
  "idle_enrolled",
  "deadline_enrolled",
  "forced_deadline_enrolled",
  "quiescence_enrolled",
  "resumed_enrolled",
  "not_eligible",
  "inspection_failed",
  "contained",
  "provider_missing",
] as const;

export type SandboxCommandContainmentOutcome =
  (typeof SANDBOX_COMMAND_CONTAINMENT_OUTCOMES)[number];

/** Idle browser/desktop release inspections by fixed outcome: `checkpointing`
 * (idle browser saves prepared), `released` (holders released without a save). */
export function recordSandboxIdleInteractionRelease(
  observability: Observability,
  outcome: IdleInteractionInspection,
): void {
  observability.incrementCounter({
    name: "opengeni_sandbox_idle_interaction_release_total",
    help: "Idle browser and desktop release inspections on warm boxes, by fixed outcome.",
    labels: { outcome },
  });
}

export function recordSandboxCommandContainment(
  observability: Observability,
  outcome: SandboxCommandContainmentOutcome,
): void {
  observability.incrementCounter({
    name: "opengeni_sandbox_command_containment_total",
    help: "Legacy retained-command containment inspections and enrolled drain commits by fixed outcome.",
    labels: { outcome },
  });
}

/** Fixed reasons the reaper drains a warm box held only by viewers
 * (docs/run-lifecycle.md, "Boxes held only by viewers"). */
export const SANDBOX_VIEWER_ONLY_DRAIN_REASONS = [
  "viewer_idle",
  "viewer_workspace_limit",
  "viewer_organization_limit",
] as const;

export type SandboxViewerOnlyDrainReason = (typeof SANDBOX_VIEWER_ONLY_DRAIN_REASONS)[number];

/** One drained viewer-only box, by fixed reason. */
export function recordSandboxViewerOnlyDrain(
  observability: Observability,
  reason: SandboxViewerOnlyDrainReason,
): void {
  observability.incrementCounter({
    name: "opengeni_sandbox_viewer_only_drains_total",
    help: "Warm boxes held only by viewers that the reaper released and drained, by fixed reason.",
    labels: { reason },
  });
}

/** Fixed reasons the reaper drains a warm box no turn holds under the plan's
 * compute bounds (docs/deployment.md, "Free compute bounds"). */
export const SANDBOX_COMPUTE_BOUNDS_DRAIN_REASONS = [
  "compute_closed",
  "compute_daily_budget",
  "compute_card_required",
  "compute_idle",
  "compute_turnless",
] as const;

export type SandboxComputeBoundsDrainReason = (typeof SANDBOX_COMPUTE_BOUNDS_DRAIN_REASONS)[number];

/** One box drained (`drained`) or asked to stop its commands
 * (`stop_requested`) under the plan's compute bounds, by fixed reason. */
export function recordSandboxComputeBoundsDrain(
  observability: Observability,
  reason: SandboxComputeBoundsDrainReason,
  mode: "drained" | "stop_requested",
): void {
  observability.incrementCounter({
    name: "opengeni_sandbox_compute_bounds_drains_total",
    help: "Warm boxes no turn holds that the reaper drained or stopped under the plan's compute bounds, by fixed reason and mode.",
    labels: { reason, mode },
  });
}

/** The unpaid sandbox fleet as one reaper pass saw it (docs/deployment.md,
 * "Unpaid fleet limits"). `state` counts passes, so an alert on its increase
 * stops on its own when the reaper moves to another replica. */
export type UnpaidSandboxFleetState = "normal" | "pressure" | "daily_budget_exhausted";

export function recordUnpaidSandboxFleet(
  observability: Observability,
  input: {
    state: UnpaidSandboxFleetState;
    warmBoxes: number | null;
    unpaidRunningBoxes: number | null;
    unpaidBoxSecondsToday: number | null;
  },
): void {
  observability.incrementCounter({
    ...UNPAID_SANDBOX_FLEET_CHECKS_METRIC,
    labels: { state: input.state },
  });
  const gauges: Array<[string, string, number | null]> = [
    [
      "opengeni_sandbox_fleet_warm_boxes",
      "Boxes of every plan on a managed provider (not self-hosted) starting or warm, as fleet pressure reads them.",
      input.warmBoxes,
    ],
    [
      "opengeni_sandbox_unpaid_fleet_running_boxes",
      "Boxes of unpaid organizations starting or warm.",
      input.unpaidRunningBoxes,
    ],
    [
      "opengeni_sandbox_unpaid_fleet_box_seconds_today",
      "Metered box seconds of unpaid organizations since 00:00 UTC.",
      input.unpaidBoxSecondsToday,
    ],
  ];
  for (const [name, help, value] of gauges) {
    if (value !== null) observability.setGauge({ name, help, value });
  }
}

/** Only call after the exact draining->cold commit reports wentCold. The
 * backend is validated against the closed contract so provider IDs and other
 * per-sandbox values can never become metric labels. */
export function recordSandboxProviderMissingBeforeCapture(
  observability: Observability,
  backend: string,
): void {
  const safeBackend = SandboxBackend.safeParse(backend).success ? backend : "unknown";
  observability.incrementCounter({
    name: "opengeni_sandbox_provider_missing_before_capture_total",
    help: "Exact sandbox cold commits after definitive provider disappearance before workspace capture.",
    labels: { backend: safeBackend },
  });
}

/** Only call after the exact draining->cold commit reports wentCold: the box
 * was already gone when a drain resumed its saved (or discarded) teardown. */
export function recordSandboxProviderGoneAfterSave(
  observability: Observability,
  backend: string,
): void {
  const safeBackend = SandboxBackend.safeParse(backend).success ? backend : "unknown";
  observability.incrementCounter({
    name: "opengeni_sandbox_provider_gone_after_save_total",
    help: "Exact sandbox cold commits whose provider box was already gone after its workspace save, before the drain stopped it.",
    labels: { backend: safeBackend },
  });
}

/** Host workspace directory outcome after a Docker drain's exact-container
 * teardown (`retained` means the directory stays on disk). */
export function recordSandboxDockerWorkspaceRelease(
  observability: Observability,
  status: "released" | "already_released" | "retained",
): void {
  observability.incrementCounter({
    name: "opengeni_sandbox_docker_workspace_release_total",
    help: "Docker drain host workspace directories released or retained after exact-container teardown.",
    labels: { status },
  });
}

export function recordSandboxRecoveryObservationGauges(
  observability: Observability,
  observations: {
    providerLosses: number;
    fallbackSelections: number;
    freshWorkspaceSelections?: number;
  },
): void {
  for (const [kind, value] of [
    ["provider_missing_before_capture", observations.providerLosses],
    ["checkpoint_fallback_selected", observations.fallbackSelections],
    ["fresh_workspace_selected", observations.freshWorkspaceSelections ?? 0],
  ] as const) {
    observability.setGauge({
      name: "opengeni_sandbox_recovery_observations_recent",
      help: "Committed sandbox recovery observations in the last 30 minutes by fixed kind.",
      labels: { kind },
      value,
    });
  }
}

/** Fixed outcomes for a committed automatic continuity decision after
 * definitive managed-provider loss: a singleton checkpoint (`selected`), a
 * shared-group checkpoint (`selected_shared`), or a new empty workspace
 * (`fresh_workspace`). Call only after the durable authorization committed. */
export const SANDBOX_AUTOMATIC_RECOVERY_OUTCOMES = [
  "selected",
  "selected_shared",
  "fresh_workspace",
] as const;
export type SandboxAutomaticRecoveryOutcome = (typeof SANDBOX_AUTOMATIC_RECOVERY_OUTCOMES)[number];

export function sandboxAutomaticRecoveryOutcome(input: {
  lane: "checkpoint" | "fresh_workspace";
  groupSessionCount: number;
}): SandboxAutomaticRecoveryOutcome {
  if (input.lane === "fresh_workspace") return "fresh_workspace";
  return input.groupSessionCount > 1 ? "selected_shared" : "selected";
}

export function recordSandboxAutomaticRecoverySelected(
  observability: Observability,
  backend: string,
  outcome: SandboxAutomaticRecoveryOutcome,
): void {
  const safeBackend = SandboxBackend.safeParse(backend).success ? backend : "unknown";
  observability.incrementCounter({
    name: "opengeni_sandbox_checkpoint_fallback_total",
    help: "System-selected continuity after managed provider loss: verified checkpoint or empty workspace.",
    labels: { backend: safeBackend, outcome },
  });
}

/** How long live boxes have held changes no checkpoint covers yet. */
export function recordSandboxCheckpointStalenessGauges(
  observability: Observability,
  staleness: { dirty: number; stale4h: number; stale12h: number; maxAgeSeconds: number },
): void {
  const values = {
    dirty: staleness.dirty,
    stale_4h: staleness.stale4h,
    stale_12h: staleness.stale12h,
  } as const;
  for (const [kind, value] of Object.entries(values)) {
    observability.setGauge({
      name: "opengeni_sandbox_checkpoint_staleness",
      help: "Live Modal sandboxes holding a write their last checkpoint did not capture, by age of the first such write.",
      labels: { kind },
      value,
    });
  }
  observability.setGauge({
    name: "opengeni_sandbox_checkpoint_age_max_seconds",
    help: "Age in seconds of the oldest write a live Modal sandbox's last checkpoint did not capture.",
    value: Number.isFinite(staleness.maxAgeSeconds) ? Math.max(0, staleness.maxAgeSeconds) : 0,
  });
}

export function recordSandboxRotationBacklogGauges(
  observability: Observability,
  backlog: {
    requested: number;
    overdue: number;
    turnBlocked: number;
    directBlocked: number;
    processBlocked: number;
    interactionBlocked: number;
  },
): void {
  const values = {
    requested: backlog.requested,
    overdue: backlog.overdue,
    turn_blocked: backlog.turnBlocked,
    direct_blocked: backlog.directBlocked,
    process_blocked: backlog.processBlocked,
    interaction_blocked: backlog.interactionBlocked,
  } as const;
  for (const [kind, value] of Object.entries(values)) {
    observability.setGauge({
      name: "opengeni_sandbox_rotation_backlog",
      help: "Current finite-lifetime sandbox rotation backlog by fixed condition.",
      labels: { kind },
      value,
    });
  }
}

const RETAINED_PROCESS_OWNER_STATES = [
  // Session-owned background commands (migration 0637). Running is live
  // session work after its launch turn ended; stopping already has a stop
  // request, so it still counts as terminal-owner backlog.
  "background_running",
  "background_stopping",
  "direct",
  "queued",
  "running",
  "requires_action",
  "recovering",
  "waiting_capacity",
  "completed",
  "failed",
  "cancelled",
  "superseded",
  "withdrawn_for_edit",
  "missing",
  "unknown",
] as const;

const RETAINED_PROCESS_OWNER_STATE_SET = new Set<string>(RETAINED_PROCESS_OWNER_STATES);

export function recordRetainedProcessInventoryGauges(
  observability: Observability,
  counts: Array<{
    ownerState: string;
    activeCount: number;
    terminalOwnerCount: number;
  }>,
): void {
  const normalized = new Map<string, { active: number; terminal: number }>();
  for (const ownerState of RETAINED_PROCESS_OWNER_STATES) {
    normalized.set(ownerState, { active: 0, terminal: 0 });
  }
  for (const count of counts) {
    const ownerState = RETAINED_PROCESS_OWNER_STATE_SET.has(count.ownerState)
      ? count.ownerState
      : "unknown";
    const current = normalized.get(ownerState)!;
    current.active += Math.max(0, count.activeCount);
    current.terminal += Math.max(0, count.terminalOwnerCount);
  }

  for (const [ownerState, count] of normalized) {
    observability.setGauge({
      name: "opengeni_retained_processes_active",
      help: "Current active retained provider processes by durable owner state.",
      labels: { owner_state: ownerState },
      value: count.active,
    });
    observability.setGauge({
      name: "opengeni_retained_processes_terminal_owner_backlog",
      help: "Current active retained processes whose owner is gone: a closed launch attempt or released direct request, or a background command already asked to stop. A running session background command is never counted.",
      labels: { owner_state: ownerState },
      value: count.terminal,
    });
  }
}

export const EXPIRED_DRAINING_BACKENDS = [...SandboxBackend.options, "unknown"] as const;

/** One reaper check of a Modal create whose reply was lost: still unresolved,
 * recovered from an exact provider receipt, or settled once the provider's
 * maximum sandbox lifetime passed. */
export function recordModalProviderCreateRecovery(
  observability: Observability,
  outcome: "unresolved" | "recovered" | "settled_expired",
): void {
  bestEffortDrainMetric(() =>
    observability.incrementCounter({
      name: "opengeni_sandbox_modal_create_recovery_checks_total",
      help: "Reaper checks of Modal creates whose outcome is unknown, by outcome.",
      labels: { outcome },
    }),
  );
}
const EXPIRED_DRAINING_BACKEND_SET = new Set<string>(EXPIRED_DRAINING_BACKENDS);
export const EXPIRED_DRAINING_AGE_BUCKETS = ["lt_5m", "5m_1h", "1h_1d", "gte_1d"] as const;

export function recordExpiredDrainingSandboxLeaseGauges(
  observability: Observability,
  counts: Array<{ backend: string; ageBucket: string; count: number }>,
): void {
  const normalized = new Map<string, number>();
  for (const backend of EXPIRED_DRAINING_BACKENDS) {
    for (const ageBucket of EXPIRED_DRAINING_AGE_BUCKETS) {
      normalized.set(`${backend}:${ageBucket}`, 0);
    }
  }
  for (const count of counts) {
    const backend = EXPIRED_DRAINING_BACKEND_SET.has(count.backend) ? count.backend : "unknown";
    if (!EXPIRED_DRAINING_AGE_BUCKETS.includes(count.ageBucket as never)) continue;
    const key = `${backend}:${count.ageBucket}`;
    normalized.set(key, (normalized.get(key) ?? 0) + Math.max(0, count.count));
  }
  for (const [key, value] of normalized) {
    const [backend, ageBucket] = key.split(":") as [string, string];
    observability.setGauge({
      name: "opengeni_sandbox_leases_expired_draining",
      help: "Current expired draining sandbox leases by backend and fixed age bucket.",
      labels: { backend, age_bucket: ageBucket },
      value,
    });
  }
}

/** Consecutive settled drain snapshot failures one lease epoch has reached. */
export const SANDBOX_DRAIN_CAPTURE_CONSECUTIVE_FAILURE_BUCKETS = [1, 2, 3, 5, 8, 13, 21];

function safeSandboxBackend(backend: string): string {
  return SandboxBackend.safeParse(backend).success ? backend : "unknown";
}

/** Closed reasons a drain pass left its box running. A drain is retried every
 * reaper period, so a box that keeps skipping must say why on each pass
 * instead of looking idle until its provider deadline. */
export const SANDBOX_DRAIN_SKIP_REASONS = [
  // The lease is gone, warm again, held again or on a newer epoch.
  "lease_gone",
  "lease_changed",
  // The capture claim's own refusals (claimWorkspaceArchiveCapture).
  "lease_fenced",
  "attempt_fenced",
  "reaper_held",
  "holder_in_progress",
  "throttled",
  "clean",
  // An open request or supervised command still owns writes on a live box.
  "mutation_in_progress",
  // The capture preflight, termination or cold commit was fenced.
  "capture_preflight_fenced",
  "not_terminated",
  "cold_commit_fenced",
] as const;
export type SandboxDrainSkipReason = (typeof SANDBOX_DRAIN_SKIP_REASONS)[number];

/** One drain pass that left its box running, by fixed reason. */
export function recordSandboxDrainSkipped(
  observability: Observability,
  input: { backend: string; reason: SandboxDrainSkipReason },
): void {
  const reason = (SANDBOX_DRAIN_SKIP_REASONS as readonly string[]).includes(input.reason)
    ? input.reason
    : "unknown";
  bestEffortDrainMetric(() =>
    observability.incrementCounter({
      name: "opengeni_sandbox_drain_skipped_total",
      help: "Drain passes that left an idle sandbox running, by backend and fixed reason. A box whose drain keeps skipping for the same reason is waiting on that blocker.",
      labels: { backend: safeSandboxBackend(input.backend), reason },
    }),
  );
}

/** Drain metrics are diagnostics: a sink that lacks a method or throws must
 * never change a drain's outcome. */
function bestEffortDrainMetric(record: () => void): void {
  try {
    record();
  } catch {
    // Ignored: the drain's own result never depends on a metric.
  }
}

/** One settled drain snapshot failure, observed with the lease epoch's new
 * consecutive failure count so alerts can tell one flaky attempt from a box
 * that keeps failing without a per-lease label. */
export function recordSandboxDrainCaptureFailure(
  observability: Observability,
  input: { backend: string; consecutiveFailures: number },
): void {
  const backend = safeSandboxBackend(input.backend);
  bestEffortDrainMetric(() =>
    observability.incrementCounter({
      name: "opengeni_sandbox_drain_capture_failures_total",
      help: "Settled workspace snapshot failures while draining an idle sandbox.",
      labels: { backend },
    }),
  );
  bestEffortDrainMetric(() =>
    observability.observeHistogram({
      name: "opengeni_sandbox_drain_capture_consecutive_failures",
      help: "Consecutive settled drain snapshot failures of one sandbox lease epoch, observed at each failure.",
      buckets: SANDBOX_DRAIN_CAPTURE_CONSECUTIVE_FAILURE_BUCKETS,
      labels: { backend },
      value: Math.max(1, Math.floor(input.consecutiveFailures)),
    }),
  );
}

/** What a drain did once full snapshots of a lease epoch kept failing:
 * `reduced_saved` published a save without rebuildable folders,
 * `reduced_failed` tried one and it failed, `reduced_unavailable` could not
 * try one (nothing to leave out, or what remains is too large), and
 * `abandoned` stopped the box without a new save. */
export function recordSandboxDrainCaptureFallback(
  observability: Observability,
  input: {
    backend: string;
    outcome: "reduced_saved" | "reduced_failed" | "reduced_unavailable" | "abandoned";
  },
): void {
  bestEffortDrainMetric(() =>
    observability.incrementCounter({
      name: "opengeni_sandbox_drain_capture_fallback_total",
      help: "Drain snapshot fallbacks after repeated failures: reduced saves and boxes stopped without a new save.",
      labels: { backend: safeSandboxBackend(input.backend), outcome: input.outcome },
    }),
  );
}

const SANDBOX_WORKSPACE_SNAPSHOT_BYTE_BUCKETS = [
  1e6, 1e7, 1e8, 5e8, 1e9, 2e9, 5e9, 1e10, 2e10, 5e10,
];
const SANDBOX_WORKSPACE_SNAPSHOT_FILE_BUCKETS = [1e3, 1e4, 5e4, 1e5, 2.5e5, 5e5, 1e6, 2.5e6, 5e6];

/** Size of /workspace when a drain snapshot settled: from the archive itself
 * when it carries a tree fingerprint, otherwise from a bounded probe taken
 * only after a failed snapshot. */
export function recordSandboxWorkspaceSnapshotSize(
  observability: Observability,
  input: {
    backend: string;
    outcome: "captured" | "failed";
    fileCount: number;
    totalFileBytes: number;
  },
): void {
  if (!Number.isFinite(input.fileCount) || !Number.isFinite(input.totalFileBytes)) return;
  const labels = { backend: safeSandboxBackend(input.backend), outcome: input.outcome };
  bestEffortDrainMetric(() =>
    observability.observeHistogram({
      name: "opengeni_sandbox_workspace_snapshot_bytes",
      help: "Total regular-file bytes under /workspace when a drain snapshot settled.",
      buckets: SANDBOX_WORKSPACE_SNAPSHOT_BYTE_BUCKETS,
      labels,
      value: Math.max(0, input.totalFileBytes),
    }),
  );
  bestEffortDrainMetric(() =>
    observability.observeHistogram({
      name: "opengeni_sandbox_workspace_snapshot_files",
      help: "Regular files under /workspace when a drain snapshot settled.",
      buckets: SANDBOX_WORKSPACE_SNAPSHOT_FILE_BUCKETS,
      labels,
      value: Math.max(0, input.fileCount),
    }),
  );
}

export const RETAINED_PROCESS_RECONCILIATION_OUTCOMES = [
  "claim_failed",
  "background_recovered",
  "proof_exited",
  "proof_lost",
  "proof_checkpoint_failed",
  "settled_exited",
  "settled_lost",
  "provider_lost_whole_box",
  "settlement_failed",
  "identity_mismatch",
  "resume_state_missing",
  "backend_unsupported",
  "provider_running",
  "provider_unknown",
  "provider_timeout",
  "provider_error",
  "provider_binding_missing",
  "provider_binding_mismatch",
  "provider_binding_adopted",
  "process_observation_unavailable",
  "quarantined_process_observation_unavailable",
  "quarantined_binding_missing",
  "quarantined_binding_mismatch",
  "defer_failed",
  "workspace_transfer_completed",
  "workspace_transfer_mismatch",
  "workspace_transfer_not_a_dispatched_save",
] as const;

export type RetainedProcessReconciliationOutcome =
  (typeof RETAINED_PROCESS_RECONCILIATION_OUTCOMES)[number];

export function recordRetainedProcessReconciliation(
  observability: Observability,
  outcome: RetainedProcessReconciliationOutcome,
): void {
  observability.incrementCounter({
    name: "opengeni_retained_process_reconciliation_total",
    help: "Bounded retained-process reconciliation observations by fixed app outcome.",
    labels: { outcome },
  });
}

export function recordCreditMicros(
  observability: Observability | undefined,
  kind: CreditMicrosKind,
  amountMicros: number,
): void {
  if (!observability || amountMicros <= 0) {
    return;
  }
  observability.incrementCounter({
    name: "opengeni_credit_micros_total",
    help: "Total credit micros recorded by kind.",
    labels: { kind },
    amount: amountMicros,
  });
}

// ── Per-model usage and money ───────────────────────────────────────────────
// `model` is the deployment catalog product id (resolved by the caller), or
// `custom` for a workspace-owned model. The recorder bounds it again: a value
// outside a conservative id shape becomes `custom`, and after
// MAX_MODEL_METRIC_LABELS distinct values per process every new value becomes
// `other`, so a catalog change or a bug can never grow the series count without
// bound. Account, workspace, user and session ids are never labels here.

/** Who pays the upstream provider for the call. */
export type ModelUsagePayer = "deployment" | "external";

const MODEL_METRIC_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
const MAX_MODEL_METRIC_LABELS = 64;
const modelMetricLabels = new WeakMap<Observability, Set<string>>();

export function boundedModelMetricLabel(observability: Observability, model: string): string {
  if (model === "custom" || model === "other") return model;
  if (!MODEL_METRIC_LABEL_PATTERN.test(model)) return "custom";
  let seen = modelMetricLabels.get(observability);
  if (!seen) {
    seen = new Set<string>();
    modelMetricLabels.set(observability, seen);
  }
  if (seen.has(model)) return model;
  if (seen.size >= MAX_MODEL_METRIC_LABELS) return "other";
  seen.add(model);
  return model;
}

function nonnegativeSafeInteger(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/**
 * One authoritative model response, by provider and catalog model. Recorded
 * behind the same durable usage-event fence as the provider-only cache metrics,
 * so a duplicate or late response is not counted twice.
 *   - `opengeni_model_responses_total{provider,model,priced}` — responses with
 *     reported usage; `priced="false"` means no provider cost estimate exists.
 *   - `opengeni_model_tokens_total{provider,model,type,source}` — `input` (all prompt
 *     tokens, including cached and cache-write), `cached_input` and
 *     `cache_write` (subsets of `input`), `output`, and `reasoning` (a subset
 *     of `output`).
 *   - `opengeni_model_provider_cost_micros_total{provider,model,payer,pricing_source,source}`
 *     — estimated upstream cost in USD micros: configured list price, or the
 *     gateway-reported cost. `payer="external"` is a customer-paid subscription
 *     or key, so that cost is a list-price equivalent Opengeni does not pay.
 */
export function recordModelResponseUsage(
  observability: Observability,
  input: {
    provider: string;
    model: string;
    payer: ModelUsagePayer;
    source?: InsightsUsageSource;
    tokens: {
      inputTokens: number | null;
      cachedTokens: number | null;
      cacheWriteTokens: number | null;
      outputTokens: number | null;
      reasoningTokens: number | null;
    };
    estimatedProviderCostMicros: number | null;
    pricingSource: "configured_list_price" | "gateway_reported" | null;
    webSearchRequests?: number;
  },
): void {
  const model = boundedModelMetricLabel(observability, input.model);
  const base = { provider: input.provider, model };
  const priced = input.pricingSource !== null && input.estimatedProviderCostMicros !== null;
  observability.incrementCounter({
    name: "opengeni_model_responses_total",
    help: "Authoritative model responses with reported usage, by provider, catalog model and whether a cost estimate exists.",
    labels: { ...base, priced: priced ? "true" : "false" },
  });
  const tokenTypes = [
    ["input", input.tokens.inputTokens],
    ["cached_input", input.tokens.cachedTokens],
    ["cache_write", input.tokens.cacheWriteTokens],
    ["output", input.tokens.outputTokens],
    ["reasoning", input.tokens.reasoningTokens],
  ] as const;
  for (const [type, value] of tokenTypes) {
    const amount = modelUsageTokenCountOrNull(value);
    if (amount === null || amount === 0) continue;
    incrementBoundedModelCacheCounter(observability, {
      name: "opengeni_model_tokens_total",
      help: "Tokens of authoritative model responses by provider, catalog model and token type (cached_input and cache_write are subsets of input; reasoning is a subset of output).",
      provider: input.provider,
      labels: { ...base, type, source: input.source ?? "other" },
      amount,
    });
  }
  const searches = nonnegativeSafeInteger(input.webSearchRequests ?? 0);
  if (searches > 0)
    observability.incrementCounter({
      name: "opengeni_model_web_search_requests_total",
      help: "Provider-run web searches billed with authoritative model responses, by provider, catalog model and payer.",
      labels: { ...base, payer: input.payer },
      amount: searches,
    });
  const cost = nonnegativeSafeInteger(input.estimatedProviderCostMicros);
  if (priced && input.pricingSource !== null && cost > 0) {
    observability.incrementCounter({
      name: "opengeni_model_provider_cost_micros_total",
      help: "Estimated upstream provider cost in USD micros by provider, catalog model, payer and pricing source.",
      labels: {
        ...base,
        payer: input.payer,
        pricing_source: input.pricingSource,
        source: input.source ?? "other",
      },
      amount: cost,
    });
  }
}

/**
 * Prompt-cache health of one recorded model call, for alerting:
 *   - `opengeni_model_prompt_cache_warm_misses_total{provider,model,class}`
 *     counts calls that read much less cache than the previous call of the
 *     same model in the session made warm, by cause. `context_replaced` is
 *     expected after compaction; `idle_gap` usually is; every other class
 *     means a request rewrote a prefix the provider had cached.
 *   - `opengeni_model_prompt_cache_missed_tokens_total{provider,model,class}`
 *     the tokens those misses failed to read.
 *   - `opengeni_model_thinking_blocks_dropped_total{provider,model,reason}`
 *     signed thinking blocks the provider dropped before inference.
 * Recorded after the fact write, which is fenced like the usage metrics.
 */
export function recordPromptCacheDiagnostics(
  observability: Observability,
  input: {
    provider: string;
    model: string;
    diagnostics: PromptCacheDiagnostics | null;
    cachedTokens?: number | null;
  },
): void {
  const diagnostics = input.diagnostics;
  if (!diagnostics) return;
  try {
    const model = boundedModelMetricLabel(observability, input.model);
    const miss = diagnostics.warmMiss;
    if (miss) {
      const labels = { provider: input.provider, model, class: miss.class };
      observability.incrementCounter({
        name: "opengeni_model_prompt_cache_warm_misses_total",
        help: "Model calls that read much less prompt cache than the previous call of the same model in the session made warm, by provider, catalog model and cause.",
        labels,
      });
      const missed = nonnegativeSafeInteger(
        miss.expectedCachedTokens - nonnegativeSafeInteger(input.cachedTokens ?? 0),
      );
      if (missed > 0)
        observability.incrementCounter({
          name: "opengeni_model_prompt_cache_missed_tokens_total",
          help: "Prompt tokens a warm prompt cache should have served but did not, by provider, catalog model and cause.",
          labels,
          amount: missed,
        });
    }
    for (const [reason, count] of Object.entries(diagnostics.thinkingBlocksDropped ?? {})) {
      const amount = nonnegativeSafeInteger(count);
      if (amount > 0)
        observability.incrementCounter({
          name: "opengeni_model_thinking_blocks_dropped_total",
          help: "Signed thinking blocks the provider dropped from model requests before inference, by provider, catalog model and reason.",
          labels: { provider: input.provider, model, reason },
          amount,
        });
    }
  } catch {
    // The fact is already committed; metrics are best-effort only.
  }
}

/**
 * Credits actually debited for one model response, recorded once when the
 * ledger row is inserted (an idempotent replay debits 0 and records nothing).
 * `funding="promotional"` is the part paid by scoped promotional grants
 * (verified-signup trial, scoped coupon offers); `funding="general"` is the
 * rest, paid from general credit: purchased credits plus any unscoped grant.
 */
export function recordModelCreditsCharged(
  observability: Observability | undefined,
  input: { provider: string; model: string; debitedMicros: number; grantDebitedMicros: number },
): void {
  if (!observability) return;
  const debited = nonnegativeSafeInteger(input.debitedMicros);
  if (debited === 0) return;
  const promotional = Math.min(debited, nonnegativeSafeInteger(input.grantDebitedMicros));
  const model = boundedModelMetricLabel(observability, input.model);
  for (const [funding, amount] of [
    ["promotional", promotional],
    ["general", debited - promotional],
  ] as const) {
    if (amount === 0) continue;
    observability.incrementCounter({
      name: "opengeni_model_credits_charged_micros_total",
      help: "Credit micros debited for model usage by provider, catalog model and funding (promotional grant or general credit).",
      labels: { provider: input.provider, model, funding },
      amount,
    });
  }
}

const MODEL_REQUEST_PHASE_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.35, 0.5, 1, 2, 5, 10, 30, 60, 300,
];

/**
 * Record provider lifecycle diagnostics from the synchronous transport observer.
 * Provider ids come from the resolved provider registry; phase/outcome are closed
 * enums. This function never performs I/O outside the in-memory metrics registry.
 */
/**
 * How a model request reached its provider, where the provider has more than
 * one transport (Codex: a new or reused Responses WebSocket, a reused one
 * continuing the previous response with only new input, or HTTP). Empty for
 * providers with a single transport.
 */
export type ModelRequestTransportLabel =
  | ""
  | "websocket_new"
  | "websocket_reused"
  | "websocket_incremental"
  | "http";

/** The bounded metric label for how a Codex request was carried. */
export function codexRequestTransportLabel(
  transport:
    | { kind: "websocket"; connection: "new" | "reused"; input: "full" | "incremental" }
    | { kind: "http" },
): ModelRequestTransportLabel {
  if (transport.kind === "http") return "http";
  if (transport.input === "incremental") return "websocket_incremental";
  return transport.connection === "reused" ? "websocket_reused" : "websocket_new";
}

export function recordModelRequestPhase(
  observability: Observability,
  input: {
    provider: string;
    /** `handshake`: the time a request waited for its new WebSocket to open. */
    phase: "handshake" | "headers" | "first_byte" | "terminal";
    outcome?: "completed" | "failed" | "timed_out";
    durationSeconds: number;
    transport?: ModelRequestTransportLabel;
  },
): void {
  const outcome = input.outcome ?? "";
  const transport = input.transport ?? "";
  observability.incrementCounter({
    name: "opengeni_model_request_phases_total",
    help: "Provider model-request lifecycle phases by bounded phase, outcome and transport.",
    labels: { provider: input.provider, phase: input.phase, outcome, transport },
  });
  observability.observeHistogram({
    name: "opengeni_model_request_phase_duration_seconds",
    help: "Monotonic seconds from provider dispatch to a model-request lifecycle phase.",
    buckets: MODEL_REQUEST_PHASE_BUCKETS,
    labels: { provider: input.provider, phase: input.phase, transport },
    value: Math.max(0, input.durationSeconds),
  });
}

/** One bounded metric family shared by every persistent Responses provider. */
export function recordResponsesTransportDiagnostic(
  observability: Observability,
  provider: string,
  event: ResponsesTransportDiagnostic,
): void {
  const labels = {
    provider,
    phase: event.phase,
    position: event.position,
    transport: codexRequestTransportLabel(event.transport),
  };
  observability.observeHistogram({
    name: "opengeni_model_transport_phase_seconds",
    help: "Persistent model transport phase duration, including final-prefix startup overlap.",
    buckets: MODEL_REQUEST_PHASE_BUCKETS,
    labels,
    value: Math.max(0, event.durationMs / 1000),
  });
  if (event.phase === "terminal") {
    observability.incrementCounter({
      name: "opengeni_model_transport_requests_total",
      help: "Persistent model transport request outcomes.",
      labels: {
        ...labels,
        outcome: event.outcome ?? "completed",
        reason: event.transport.kind === "http" ? event.transport.reason : "",
      },
    });
    if (
      event.promptTokens !== undefined &&
      event.promptTokens > 0 &&
      event.cachedTokens !== undefined
    ) {
      observability.observeHistogram({
        name: "opengeni_model_transport_cache_ratio",
        help: "Provider-reported cache ratio on completed persistent requests, first versus later in a turn.",
        labels: { provider, position: event.position },
        buckets: MODEL_CACHE_HIT_RATIO_BUCKETS,
        value: Math.min(1, event.cachedTokens / event.promptTokens),
      });
    }
  }
  if (event.inputBytes !== undefined && event.fullInputBytes !== undefined) {
    for (const [kind, value] of [
      ["wire", event.inputBytes],
      ["full", event.fullInputBytes],
    ] as const) {
      observability.incrementCounter({
        name: "opengeni_model_transport_input_bytes_total",
        help: "Wire and equivalent full request bytes for persistent model transport.",
        labels: { provider, kind },
        amount: value,
      });
    }
  }
}

export type TurnStartupPhase =
  | "services_initialization"
  | "claim_catalog_read"
  | "claim_atomic"
  | "claim_transaction_admission"
  | "claim_savepoint_admission"
  | "claim_rls_setup"
  | "claim_scoped_callback"
  | "claim_continued_accounts"
  | "claim_update_authority"
  | "claim_session_read"
  | "claim_capability_settings"
  | "claim_provider_settings"
  | "learning_policy_freeze"
  | "attachment_authority_projection"
  | "claim_and_policy"
  | "turn_start_settlement"
  | "credential_selection"
  | "credential_identity_read"
  | "credential_entitlements"
  | "credential_entitlement_refresh"
  | "credential_health_recovery"
  | "credential_placement"
  | "credential_selection_receipt"
  | "runtime_preparation"
  | "session_mcp_settings"
  | "sandbox_establish"
  | "credential_resolution"
  | "credential_mint"
  | "credential_materialization"
  | "client_publication"
  | "client_readiness"
  | "credential_seed"
  | "credential_hooks"
  | "artifact_runtime"
  | "run_credential_binding"
  | "run_git_credential_mint"
  | "sandbox_provision_receipt"
  | "startup_phase_delivery"
  | "file_resolution"
  | "tool_context_preparation"
  | "tool_preparation"
  | "tool_server_construction"
  | "tool_required_connect"
  | "tool_optional_connect"
  | "tool_eager_tool_list"
  | "tool_list_join"
  | "tool_attempt_catalog_build"
  | "tool_attempt_catalog_persist"
  | "tool_workspace_gateway_catalog_build"
  | "post_tool_preparation"
  | "agent_construction"
  | "post_agent_preparation"
  | "file_materialization"
  | "history_preparation"
  | "history_system_update_load"
  | "history_current_attachment_resolution"
  | "history_durable_history_load"
  | "history_sandbox_envelope_load"
  | "history_canonical_projection"
  | "history_provider_projection"
  | "history_attachment_ref_projection"
  | "history_screenshot_materialization"
  | "history_model_attachment_projection"
  | "history_runtime_input_assembly"
  | "history_artifact_candidate_scan"
  | "history_generated_image_materialization"
  | "history_position_load"
  | "owned_sandbox_setup"
  | "earlier_attempt_usage_settlement"
  | "runtime_stream_initialization"
  | "model_request_preparation"
  | "model_sdk_serialization"
  | "model_prepare_sandbox_agent_preparation"
  | "model_prepare_sandbox_agent_manifest_inventory"
  | "model_prepare_sandbox_session_manifest_inventory"
  | "model_prepare_sandbox_manifest_apply"
  | "model_prepare_sandbox_entry_materialization"
  | "model_prepare_sandbox_running_check"
  | "model_prepare_sandbox_start"
  | "model_prepare_sandbox_client_create"
  | "model_prepare_sandbox_client_resume"
  | "model_prepare_sandbox_client_delete"
  | "model_prepare_sandbox_client_state_serialize"
  | "model_prepare_sandbox_client_reuse_check"
  | "model_prepare_sandbox_workspace_mutation_admission"
  | "model_prepare_sandbox_workspace_mutation_provider"
  | "model_prepare_sandbox_workspace_mutation_settlement"
  | "model_prepare_sandbox_first_routed_resolution_other"
  | "model_prepare_sandbox_first_routed_mutation_admission"
  | "model_prepare_sandbox_first_routed_provider_operation"
  | "model_prepare_sandbox_first_routed_mutation_settlement"
  | "model_prepare_sandbox_first_routed_other"
  | "model_prepare_sandbox_snapshot_wait"
  | "model_prepare_runner_before_first_sandbox_operation"
  | "model_prepare_sdk_after_first_sandbox_operation"
  | "model_prepare_runner_before_mcp_tools"
  | "model_prepare_mcp_tools_snapshot"
  | "model_prepare_mcp_tools_before_input_filter"
  | "model_prepare_mcp_tools_before_repository_skill_discovery"
  | "model_prepare_repository_skill_discovery"
  | "model_prepare_repository_skill_discovery_before_input_filter"
  | "model_prepare_input_filter_base"
  | "model_prepare_input_filter_genesis"
  | "model_prepare_input_filter_host"
  | "model_prepare_input_filter_tool_output"
  | "model_prepare_input_filter_modality"
  | "model_prepare_input_filter_context"
  | "model_prepare_responses_input_conversion"
  | "model_prepare_responses_request_build"
  | "model_credential_resolution"
  | "model_wire_normalization"
  | "model_request_audit"
  | "stream_bootstrap";

export type TurnStartupOutcome = "completed" | "failed";
export type TurnStartupMilestone = "queue" | "provider_dispatch" | "first_byte";
export type TurnStartupCache = "hit" | "miss" | "disabled" | "none";
export type TurnStartupCountBucket = "0" | "1" | "2-5" | "6-20" | "21+" | "unknown";
export type TurnSandboxEstablishPolicy = "eager" | "on-demand";
export type TurnSandboxEstablishReason =
  | "eligible"
  | "lazy_disabled"
  | "machine_primary"
  | "backend_none"
  | "initial_run_credentials"
  | "initial_run_credentials_deferred"
  | "generated_video_files"
  | "signed_file_resources";
export type SandboxLogicalProvisionCategory =
  | "create"
  | "resume"
  | "exec_readiness"
  | "sibling_warming"
  | "lease_superseded"
  | "drain_capture_wait"
  | "archive_recovery"
  | "provider_transport"
  | "configuration"
  | "unknown";
export type SandboxLogicalProvisionStage =
  | "create"
  | "resume"
  | "exec_readiness"
  | "sibling_warming"
  | "lease_admission"
  | "lifecycle_wait"
  | "archive_recovery"
  | "configuration"
  | "provider_transport"
  | "unknown";
export type SandboxLogicalProvisionOutcome = "completed" | "expected_transition" | "failed";
export type SandboxProvisionAttemptOutcome = "completed" | "retrying" | "failed";

const TURN_STARTUP_PHASE_BUCKETS = [
  0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120,
];
const TURN_STARTUP_MILESTONE_BUCKETS = [
  ...TURN_STARTUP_PHASE_BUCKETS,
  300,
  600,
  1_800,
  3_600,
  7_200,
];

export function turnStartupCountBucket(count: number | null): TurnStartupCountBucket {
  if (count === null || !Number.isFinite(count) || count < 0) return "unknown";
  if (count === 0) return "0";
  if (count === 1) return "1";
  if (count <= 5) return "2-5";
  if (count <= 20) return "6-20";
  return "21+";
}

/**
 * Measure startup operations, including nested and parallel work. These are
 * not additive critical-path intervals; use milestones for elapsed latency.
 * Every label is a closed or configuration-derived enum; high-cardinality turn,
 * session, credential, connection, file, and model identifiers are forbidden.
 */
export function recordTurnStartupPhase(
  observability: Observability,
  input: {
    phase: TurnStartupPhase;
    provider: string;
    backend: string;
    outcome: TurnStartupOutcome;
    durationSeconds: number;
    count?: number | null;
    cache?: TurnStartupCache;
    /** Trace-only lookup for the completed claim while its execution root is still open. */
    executionCorrelationId?: string;
  },
): void {
  completedOperationSpan(observability, `worker.prepare.${input.phase}`, input.durationSeconds, {
    provider: input.provider,
    backend: input.backend,
    outcome: input.outcome,
    ...(input.phase === "claim_and_policy" &&
    /^turn_[0-9a-f]{32}$/.test(input.executionCorrelationId ?? "")
      ? { correlationId: input.executionCorrelationId }
      : {}),
  });
  observability.observeHistogram({
    name: "opengeni_turn_startup_phase_duration_seconds",
    help: "Turn startup phase duration before the model response stream begins.",
    buckets: TURN_STARTUP_PHASE_BUCKETS,
    labels: {
      phase: input.phase,
      provider: input.provider,
      backend: input.backend,
      outcome: input.outcome,
      count_bucket: turnStartupCountBucket(input.count ?? null),
      cache: input.cache ?? "none",
    },
    value: Math.max(0, input.durationSeconds),
  });
}

const REPOSITORY_SKILL_DISCOVERY_ERROR_CLASS_SET: ReadonlySet<string> = new Set(
  REPOSITORY_SKILL_DISCOVERY_ERROR_CLASSES,
);
const REPOSITORY_SKILL_DISCOVERY_HANDLING = new Set(["propagated", "degraded", "unreachable"]);

/** Failed repository skill discovery runs by bounded error class. `handling`
 * says whether the turn continued without repository skills (`degraded`,
 * `unreachable`) or the error reached turn recovery (`propagated`). */
export function recordRepositorySkillDiscoveryFailure(
  observability: Observability,
  input: { backend: string; errorClass: string; handling: string },
): void {
  observability.incrementCounter({
    name: "opengeni_repository_skill_discovery_failures_total",
    help: "Failed repository skill discovery runs by bounded error class and handling (propagated reached turn recovery; degraded and unreachable continued without repository skills).",
    labels: {
      backend: SandboxBackend.safeParse(input.backend).success ? input.backend : "unknown",
      error_class: REPOSITORY_SKILL_DISCOVERY_ERROR_CLASS_SET.has(input.errorClass)
        ? input.errorClass
        : "other",
      handling: REPOSITORY_SKILL_DISCOVERY_HANDLING.has(input.handling) ? input.handling : "other",
    },
  });
}

/** One unusable repository skill search path or skill folder skipped in a
 * run that otherwise completed. Counts entries, not runs. */
export function recordRepositorySkillEntrySkipped(
  observability: Observability,
  input: { backend: string; errorClass: string },
): void {
  observability.incrementCounter({
    name: "opengeni_repository_skill_entries_skipped_total",
    help: "Repository skill search paths or skill folders skipped because the workspace answered but the entry could not be used, by bounded error class. Counts entries, not discovery runs.",
    labels: {
      backend: SandboxBackend.safeParse(input.backend).success ? input.backend : "unknown",
      error_class: REPOSITORY_SKILL_DISCOVERY_ERROR_CLASS_SET.has(input.errorClass)
        ? input.errorClass
        : "other",
    },
  });
}

/** One model-preparation phase measurement from the runtime: its startup
 * phase timing, plus the bounded discovery-failure counter when it failed. */
export function recordModelPreparationPhase(
  observability: Observability,
  input: {
    provider: string;
    backend: string;
    measurement: ModelPreparationMeasurement;
  },
): void {
  const { measurement } = input;
  recordTurnStartupPhase(observability, {
    phase: `model_prepare_${measurement.phase}`,
    provider: input.provider,
    backend: input.backend,
    outcome: measurement.outcome,
    durationSeconds: measurement.durationSeconds,
    ...(measurement.count === undefined ? {} : { count: measurement.count }),
  });
  if (measurement.failure)
    recordRepositorySkillDiscoveryFailure(observability, {
      backend: input.backend,
      errorClass: measurement.failure.errorClass,
      handling: measurement.failure.handling,
    });
  for (const errorClass of measurement.skipped ?? [])
    recordRepositorySkillEntrySkipped(observability, { backend: input.backend, errorClass });
}

/** Observe an existing dependency only. Child intervals can overlap and are
 * not additive; observer failure must never change authority or error identity. */
export async function measureTurnStartupPhase<T>(
  observability: Observability,
  input: Omit<Parameters<typeof recordTurnStartupPhase>[1], "durationSeconds" | "outcome">,
  work: () => Promise<T>,
): Promise<T> {
  const started = performance.now();
  let outcome: TurnStartupOutcome = "failed";
  try {
    const result = await work();
    outcome = "completed";
    return result;
  } finally {
    try {
      recordTurnStartupPhase(observability, {
        ...input,
        outcome,
        durationSeconds: (performance.now() - started) / 1_000,
      });
    } catch {
      // Telemetry is not an execution gate.
    }
  }
}

/** One remote MCP server's cross-turn tool list lookup. */
export function recordMcpToolListCacheLookup(
  observability: Observability,
  outcome: "hit" | "miss",
): void {
  observability.incrementCounter({
    name: "opengeni_mcp_tool_list_cache_lookups_total",
    help: "Remote MCP tool lists served from the cross-turn cache (hit) or listed live (miss).",
    labels: { outcome },
  });
}

/** Background MCP preparation must not inflate startup phase distributions. */
export function recordToolPreparationPhase(
  observability: Observability,
  input: ToolPreparationPhaseMeasurement & { provider: string; backend: string },
): void {
  if (input.execution === "blocking") {
    recordTurnStartupPhase(observability, {
      ...input,
      phase: `tool_${input.phase}`,
    });
    return;
  }
  completedOperationSpan(
    observability,
    `worker.tool_prepare.${input.phase}`,
    input.durationSeconds,
    {
      provider: input.provider,
      backend: input.backend,
      outcome: input.outcome,
    },
  );
  observability.observeHistogram({
    name: "opengeni_tool_background_preparation_duration_seconds",
    help: "Nonblocking MCP preparation operations; may overlap startup and later execution.",
    buckets: TURN_STARTUP_PHASE_BUCKETS,
    labels: {
      phase: input.phase,
      provider: input.provider,
      backend: input.backend,
      outcome: input.outcome,
    },
    value: Math.max(0, input.durationSeconds),
  });
}

/** Completed measurements become siblings under the scoped physical attempt.
 * They never establish ambient ancestry for work which has already finished. */
function completedOperationSpan(
  observability: Observability,
  name: string,
  durationSeconds: number,
  attributes: {
    outcome: string;
    provider?: string;
    backend?: string;
    tool?: string;
    op?: string;
    purpose?: string;
    correlationId?: string | undefined;
  },
): void {
  if (!Number.isFinite(durationSeconds) || durationSeconds < 0) return;
  try {
    const failed = [
      "failed",
      "error",
      "provider_declared_error",
      "auth_needed",
      "outcome_uncertain",
      "timeout",
      "thrown_transport_error",
      "thrown_protocol_error",
    ].includes(attributes.outcome);
    observability
      .startSpan(name, attributes, { startTimeMs: Date.now() - durationSeconds * 1_000 })
      .end({
        ...(failed ? { error: true } : {}),
      });
  } catch {
    // Observers cannot change the completed model/tool/phase outcome.
  }
}

/**
 * Explain why a turn did or did not keep provider sandbox work off the
 * pre-model critical path. The reason is a closed enum: never attach session,
 * sandbox, credential, or file identifiers here.
 */
export function recordTurnSandboxEstablishPolicy(
  observability: Observability,
  input: {
    policy: TurnSandboxEstablishPolicy;
    reason: TurnSandboxEstablishReason;
    backend: string;
  },
): void {
  observability.incrementCounter({
    name: "opengeni_turn_sandbox_establish_policy_total",
    help: "Turn sandbox establish policy decisions by bounded reason.",
    labels: {
      policy: input.policy,
      reason: input.reason,
      backend: input.backend,
    },
  });
}

/** Physical establish/resume attempts inside one logical provision. Safe
 * lifecycle retries are counted here, never as another user-visible failure. */
export function recordSandboxProvisionAttempt(
  observability: Observability,
  input: {
    backend: string;
    stage: SandboxLogicalProvisionStage;
    category: SandboxLogicalProvisionCategory;
    outcome: SandboxProvisionAttemptOutcome;
    durationSeconds: number;
  },
): void {
  const labels = {
    backend: input.backend,
    stage: input.stage,
    category: input.category,
    outcome: input.outcome,
  };
  try {
    observability.incrementCounter({
      name: "opengeni_sandbox_provision_attempts_total",
      help: "Internal physical attempts within logical sandbox provisions.",
      labels,
    });
    observability.observeHistogram({
      name: "opengeni_sandbox_provision_attempt_duration_seconds",
      help: "Internal sandbox provision attempt duration by bounded structural outcome.",
      buckets: TURN_STARTUP_PHASE_BUCKETS,
      labels,
      value: Math.max(0, input.durationSeconds),
    });
  } catch {
    try {
      observability.incrementCounter({
        name: "opengeni_observability_observer_errors_total",
        help: "Observability observer failures isolated from product execution.",
        labels: { observer: "sandbox_provision" },
      });
    } catch {
      // The registry itself is unhealthy; provisioning remains authoritative.
    }
  }
}

/** One terminal observation for one correlation-qualified logical provision. */
export function recordSandboxLogicalProvision(
  observability: Observability,
  input: {
    backend: string;
    stage: SandboxLogicalProvisionStage;
    category: SandboxLogicalProvisionCategory | "none";
    outcome: SandboxLogicalProvisionOutcome;
    expected: boolean;
    internalAttempts: number;
    durationSeconds: number;
  },
): void {
  const labels = {
    backend: input.backend,
    stage: input.stage,
    category: input.category,
    outcome: input.outcome,
    expected: input.expected ? "true" : "false",
  };
  try {
    observability.incrementCounter({
      name: "opengeni_sandbox_provisions_total",
      help: "Logical sandbox provisions by terminal outcome and bounded failure taxonomy.",
      labels,
    });
    observability.observeHistogram({
      name: "opengeni_sandbox_provision_duration_seconds",
      help: "Logical sandbox provision duration including internal safe retries.",
      buckets: TURN_STARTUP_PHASE_BUCKETS,
      labels,
      value: Math.max(0, input.durationSeconds),
    });
    observability.observeHistogram({
      name: "opengeni_sandbox_provision_internal_attempts",
      help: "Internal physical attempts per terminal logical sandbox provision.",
      buckets: [1, 2, 3, 4, 5, 8],
      labels,
      value: Math.max(1, input.internalAttempts),
    });
  } catch {
    try {
      observability.incrementCounter({
        name: "opengeni_observability_observer_errors_total",
        help: "Observability observer failures isolated from product execution.",
        labels: { observer: "sandbox_provision" },
      });
    } catch {
      // The registry itself is unhealthy; provisioning remains authoritative.
    }
  }
}

export function recordSandboxSharedPreparation(
  observability: Observability,
  measurement: {
    path: "owner" | "joined" | "reused";
    outcome: "completed" | "failed";
    durationSeconds: number;
  },
): void {
  observability.observeHistogram({
    name: "opengeni_sandbox_shared_preparation_duration_seconds",
    help: "Duration of exact-lease immutable sandbox preparation by durable coordination path and outcome.",
    labels: { path: measurement.path, outcome: measurement.outcome },
    value: Math.max(0, measurement.durationSeconds),
  });
}

export function recordTurnWorkerPreparationTotal(
  observability: Observability,
  input: {
    provider: string;
    backend: string;
    outcome: TurnStartupOutcome;
    durationSeconds: number;
  },
): void {
  observability.observeHistogram({
    name: "opengeni_turn_worker_preparation_duration_seconds",
    help: "Worker preparation from the durable turn-start boundary until entering the runtime; lazy SDK request preparation and model-request audit are separate phases.",
    buckets: TURN_STARTUP_PHASE_BUCKETS,
    labels: {
      provider: input.provider,
      backend: input.backend,
      outcome: input.outcome,
    },
    value: Math.max(0, input.durationSeconds),
  });
}

/**
 * Measure cumulative user-visible startup latency from the durable turn queue
 * timestamp to a bounded milestone. Unlike the per-phase histogram above,
 * these samples are end-to-end and can therefore back real queue/dispatch/TTFB
 * SLOs without adding turn or session identifiers to Prometheus.
 */
export function recordTurnStartupMilestone(
  observability: Observability,
  input: {
    milestone: TurnStartupMilestone;
    provider: string;
    backend: string;
    outcome: TurnStartupOutcome;
    failureOrigin?: FailureOrigin;
    durationSeconds: number;
    /**
     * Seconds from the start of the turn attempt that reached the milestone.
     * Ignored for the queue milestone.
     */
    sinceAttemptStartSeconds?: number | null;
  },
): void {
  const labels = {
    milestone: input.milestone,
    provider: input.provider,
    backend: input.backend,
    outcome: input.outcome,
  };
  observability.observeHistogram({
    name: "opengeni_turn_startup_milestone_duration_seconds",
    help: "Cumulative seconds from durable turn queueing to a bounded startup milestone.",
    buckets: TURN_STARTUP_MILESTONE_BUCKETS,
    labels: {
      ...labels,
      failure_origin: input.outcome === "failed" ? (input.failureOrigin ?? "platform") : "none",
    },
    value: Math.max(0, input.durationSeconds),
  });
  if (
    input.milestone === "queue" ||
    input.sinceAttemptStartSeconds === null ||
    input.sinceAttemptStartSeconds === undefined ||
    !Number.isFinite(input.sinceAttemptStartSeconds)
  ) {
    return;
  }
  // Same milestone measured from the start of the attempt that reached it
  // rather than from acceptance. It excludes time a prompt spent queued behind
  // an earlier turn in its session, a subscription capacity wait or a gap
  // before a recovery attempt, so it reflects only this attempt's claim,
  // preparation and provider latency.
  observability.observeHistogram({
    name: "opengeni_turn_startup_since_attempt_start_seconds",
    help: "Seconds from the start of the turn attempt that reached a startup milestone; excludes time queued behind an earlier turn, capacity waits and recovery gaps.",
    buckets: TURN_STARTUP_MILESTONE_BUCKETS,
    labels,
    value: Math.max(0, input.sinceAttemptStartSeconds),
  });
}

// ── Streaming SLIs ────────────────────────────────────────────────────────────
// Instruments the token-streaming pipeline so "streaming is sluggish" is a number,
// not a vibe. Split across the three attributable stages so an operator can tell
// WHERE the latency lives: the model (TTFT + inter-delta gaps), our durable write
// path (append latency), or delivery (publish latency + batcher flush shape). All
// labels are bounded (provider from the model registry, a two-value delta class) —
// never a session id or a raw user-supplied model string.

export type StreamDeltaClass = "message" | "reasoning";

/** Content-delta classes only. A `null` return means "not a content delta" — the
 *  event that re-arms the TTFT anchor and closes an inter-delta run. */
function contentDeltaClass(type: SessionEventType): StreamDeltaClass | null {
  if (type === "agent.message.delta") {
    return "message";
  }
  if (type === "agent.reasoning.delta") {
    return "reasoning";
  }
  return null;
}

// TTFT lives on a human-perceptible scale, but reasoning models legitimately
// think for tens of seconds before their first streamed token. The finite
// buckets therefore run well past 10s: a top bucket at 10s made every slower
// first token land in +Inf, so p50/p99 saturated at exactly "10" and hid how
// slow the tail really was.
const STREAM_TTFT_BUCKETS = [
  0.02, 0.05, 0.1, 0.2, 0.35, 0.5, 0.75, 1, 1.5, 2, 3, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 300,
];
const STREAM_INTER_DELTA_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.35, 0.5, 1, 2, 5];
// Opengeni's own per-request work before the provider sees bytes: admission,
// durable history/audit checkpoints, request build. Normally milliseconds to a
// second; tens of seconds means our database or consumer is the bottleneck.
const MODEL_REQUEST_PRE_DISPATCH_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120,
];

/**
 * Exclusive, consecutive stages of one model request's pre-dispatch time. Each
 * runs from the moment it is entered until the next stage is entered or the
 * request is dispatched, so the stages of one request add up to its
 * `opengeni_model_request_pre_dispatch_seconds` sample.
 *
 *   - `settlement_wait`: the previous response's durable settlement.
 *   - `admission`: the per-call admission (durable history reconcile, run and
 *     credit revalidation, Steer check).
 *   - `request_build`: SDK request serialization and provider body policy,
 *     up to the provider transport.
 *   - `credential`: the provider credential for this request.
 *   - `dispatch_checkpoint`: the durable history and route checkpoint.
 *   - `request_audit`: the durable request audit event.
 *   - `provider_admission`: provider-side admission, such as the durable
 *     one-shot subscription reservation.
 *   - `transport`: the remaining transport work: residency, wire capture and
 *     the connection, up to the bytes leaving this process.
 */
export const MODEL_REQUEST_PRE_DISPATCH_STAGES = [
  "settlement_wait",
  "admission",
  "request_build",
  "credential",
  "dispatch_checkpoint",
  "request_audit",
  "provider_admission",
  "transport",
] as const;
export type ModelRequestPreDispatchStage = (typeof MODEL_REQUEST_PRE_DISPATCH_STAGES)[number];

/** First streamed content of a provider response. `any` is the first reasoning
 *  or answer delta; `text` is the first answer-text delta. They overlap — never
 *  sum across `content`. */
export type ProviderFirstContent = "any" | "text";

/**
 * Per-stream timing tracker fed every normalized runtime event in push order,
 * plus two producer-side hooks. It separates OUR latency from the PROVIDER's:
 *
 *   - `opengeni_stream_ttft_seconds{provider}` — user-perceived (re)start latency:
 *     time from a stream start / structural boundary (tool call, tool result,
 *     completed message, usage frame) to the first streamed content delta. It
 *     mixes our between-call work with provider time; keep it for the absolute
 *     dashboard view, not for provider alerting.
 *   - `opengeni_model_request_pre_dispatch_seconds{provider}` — OUR per-request
 *     latency: SDK model entry (the first admission check) to the literal
 *     provider dispatch. Covers admission, the durable history checkpoint,
 *     credit revalidation, the durable request audit and request build.
 *   - `opengeni_model_request_pre_dispatch_stage_seconds{provider,stage}` —
 *     the same per-request latency split into exclusive consecutive stages
 *     (`MODEL_REQUEST_PRE_DISPATCH_STAGES`) that add up to it.
 *   - `opengeni_model_provider_ttft_seconds{provider,content}` — the PROVIDER's
 *     latency: literal dispatch to the first streamed `any` (reasoning or text)
 *     delta and to the first answer `text` delta. Includes network, provider
 *     queueing, prompt prefill and reasoning before the first streamed token.
 *   - `opengeni_stream_inter_delta_gap_seconds{provider,class}` — gap between
 *     consecutive content deltas of the SAME class, reset at every structural
 *     event so a gap never spans a tool call or a model boundary.
 *
 * Dispatch timing deliberately survives structural events: the consumer may
 * still be persisting the previous response's tool results when the producer
 * dispatches the next request, but the next request's first delta always
 * follows its own dispatch. Purely observational and clock-injectable.
 *
 * `completeResponse` also returns the same measurements for one model call,
 * which the worker stores on its usage event and Insights fact. The next model
 * entry waits until the consumer has settled the previous response, so a
 * response's terminal event is always read before the next dispatch.
 * A call that needs several requests before its one terminal response (a
 * transport retry, or a provider continuation such as Claude's `pause_turn`)
 * is measured from its first dispatch and keeps that request's pre-dispatch
 * work, so its duration and first token cover the whole response.
 */
export class StreamTimingMetrics {
  private readonly now: () => number;
  private ttftAnchor: number;
  private ttftArmed = true;
  private readonly lastDeltaAt = new Map<StreamDeltaClass, number>();
  private modelEntryAt: number | null = null;
  /** The pre-dispatch stage now running, and since when. */
  private stage: { name: ModelRequestPreDispatchStage; since: number } | null = null;
  private readonly stageMs = new Map<ModelRequestPreDispatchStage, number>();
  private dispatchedAt: number | null = null;
  private readonly providerFirstRecorded = new Set<ProviderFirstContent>();
  /** When the previous call's terminal response was read, until the next model entry. */
  private responseEndedAt: number | null = null;
  /** Response end to model entry of the request now in preparation. */
  private beforeModelEntryMs: number | null = null;
  /**
   * Set when the previous response's end was read after the request now in
   * preparation had already entered (the SDK starts the next request before
   * the terminal event is read): the gap starts at that read, and each stage
   * counts only its time after it.
   */
  private lateResponseEnd: { at: number; stageMsBefore: Map<string, number> } | null = null;
  /** The model call awaiting its terminal response, if one was dispatched. */
  private openCall: {
    dispatchedAt: number;
    preDispatchMs: number | null;
    firstContentAt: number | null;
    firstTextAt: number | null;
  } | null = null;

  constructor(
    private readonly observability: Observability,
    private readonly options: { provider: string; now?: () => number },
  ) {
    this.now = options.now ?? (() => performance.now());
    this.ttftAnchor = this.now();
  }

  /** Producer side: the SDK entered a model request (first admission check).
   *  Keep the earliest model entry, but ignore transport rechecks: native
   *  providers can run those after dispatch, while the response is in flight. */
  onModelRequestEntry(point: "model_entry" | "transport" = "model_entry"): void {
    if (point !== "model_entry") return;
    if (this.modelEntryAt !== null) return;
    this.modelEntryAt = this.now();
    this.beforeModelEntryMs =
      this.responseEndedAt === null ? null : Math.max(0, this.modelEntryAt - this.responseEndedAt);
    this.responseEndedAt = null;
    this.stageMs.clear();
    this.stage = { name: "settlement_wait", since: this.modelEntryAt };
  }

  /**
   * Producer side: the model request now in preparation entered `stage`. The
   * stage before it ends here. Ignored between a dispatch and the next model
   * entry, so post-dispatch work (a continuation's re-admission, a transport
   * recheck) never lands in a later request's stages.
   */
  enterPreDispatchStage(stage: ModelRequestPreDispatchStage): void {
    if (this.modelEntryAt === null || this.stage === null) return;
    if (this.stage.name === stage) return;
    const at = this.now();
    this.closeStage(at);
    this.stage = { name: stage, since: at };
  }

  private closeStage(at: number): void {
    if (!this.stage) return;
    const elapsed = Math.max(0, at - this.stage.since);
    this.stageMs.set(this.stage.name, (this.stageMs.get(this.stage.name) ?? 0) + elapsed);
  }

  /** Producer side: request bytes are about to leave this process. */
  onProviderDispatch(): void {
    const at = this.now();
    let preDispatchMs: number | null = null;
    if (this.modelEntryAt !== null) {
      preDispatchMs = Math.max(0, at - this.modelEntryAt);
      this.observability.observeHistogram({
        name: "opengeni_model_request_pre_dispatch_seconds",
        help: "Seconds of Opengeni work from SDK model-request entry to literal provider dispatch.",
        buckets: MODEL_REQUEST_PRE_DISPATCH_BUCKETS,
        labels: { provider: this.options.provider },
        value: preDispatchMs / 1000,
      });
      this.closeStage(at);
      for (const [stage, ms] of this.stageMs) {
        this.observability.observeHistogram({
          name: "opengeni_model_request_pre_dispatch_stage_seconds",
          help: "Seconds of one model request's pre-dispatch time spent in each exclusive stage; a request's stages add up to its pre-dispatch time.",
          buckets: MODEL_REQUEST_PRE_DISPATCH_BUCKETS,
          labels: { provider: this.options.provider, stage },
          value: ms / 1000,
        });
      }
      if (this.beforeModelEntryMs !== null) {
        // The whole gap from the previous response to this dispatch, split
        // into the time before the SDK asked for this request (tools and the
        // run loop) and this request's own pre-dispatch stages.
        const gap = (phase: string, ms: number) =>
          this.observability.observeHistogram({
            name: "opengeni_model_response_to_next_dispatch_seconds",
            help: "Seconds from a model response's end to the next request's literal provider dispatch in the same stream, by phase; total is the whole gap.",
            buckets: MODEL_REQUEST_PRE_DISPATCH_BUCKETS,
            labels: { provider: this.options.provider, phase },
            value: ms / 1000,
          });
        const late = this.lateResponseEnd;
        gap("total", late ? Math.max(0, at - late.at) : this.beforeModelEntryMs + preDispatchMs);
        gap("before_model_entry", this.beforeModelEntryMs);
        for (const [stage, ms] of this.stageMs) {
          gap(stage, Math.max(0, ms - (late?.stageMsBefore.get(stage) ?? 0)));
        }
      }
      this.beforeModelEntryMs = null;
      this.lateResponseEnd = null;
      this.stageMs.clear();
      this.stage = null;
      this.modelEntryAt = null;
    }
    // A response end not yet claimed by a model entry never carries over a
    // dispatch into a later request's gap.
    this.responseEndedAt = null;
    // A transport retry re-dispatches the same request; the first delta then
    // belongs to the latest dispatch.
    this.dispatchedAt = at;
    this.providerFirstRecorded.clear();
    // Later dispatches before the terminal response belong to the same call.
    this.openCall ??= { dispatchedAt: at, preDispatchMs, firstContentAt: null, firstTextAt: null };
  }

  onEvent(type: SessionEventType): void {
    const deltaClass = contentDeltaClass(type);
    if (deltaClass === null) {
      // A non-content event: the model paused emitting. Re-arm TTFT so the next
      // content delta measures (re)start latency, and close every inter-delta run
      // so no gap spans a tool call / model boundary.
      this.ttftAnchor = this.now();
      this.ttftArmed = true;
      this.lastDeltaAt.clear();
      return;
    }
    const at = this.now();
    if (this.openCall) {
      this.openCall.firstContentAt ??= at;
      if (deltaClass === "message") this.openCall.firstTextAt ??= at;
    }
    if (this.ttftArmed) {
      this.observability.observeHistogram({
        name: "opengeni_stream_ttft_seconds",
        help: "Seconds from a stream start or structural boundary to the next streamed content delta (user-perceived; includes Opengeni between-call work).",
        buckets: STREAM_TTFT_BUCKETS,
        labels: { provider: this.options.provider },
        value: Math.max(0, (at - this.ttftAnchor) / 1000),
      });
      this.ttftArmed = false;
    }
    if (this.dispatchedAt !== null) {
      this.observeProviderFirst("any", at);
      if (deltaClass === "message") this.observeProviderFirst("text", at);
    }
    const last = this.lastDeltaAt.get(deltaClass);
    if (last !== undefined) {
      this.observability.observeHistogram({
        name: "opengeni_stream_inter_delta_gap_seconds",
        help: "Seconds between consecutive streamed content deltas of the same class.",
        buckets: STREAM_INTER_DELTA_BUCKETS,
        labels: { provider: this.options.provider, class: deltaClass },
        value: Math.max(0, (at - last) / 1000),
      });
    }
    this.lastDeltaAt.set(deltaClass, at);
  }

  /**
   * Consumer side: the dispatched call's terminal response was read. Returns its
   * timing once, measured from the call's first dispatch, or null when no call
   * is open (for example a mirrored terminal event, or a provider that reports
   * no dispatch).
   */
  completeResponse(): ModelCallTiming | null {
    const call = this.openCall;
    if (!call) return null;
    this.openCall = null;
    const endedAt = this.now();
    if (this.modelEntryAt === null) {
      this.responseEndedAt = endedAt;
    } else {
      // The next request already entered: its gap starts now, with nothing
      // before its model entry, and its stages count only from here.
      const stageMsBefore = new Map<string, number>(this.stageMs);
      if (this.stage) {
        stageMsBefore.set(
          this.stage.name,
          (stageMsBefore.get(this.stage.name) ?? 0) + Math.max(0, endedAt - this.stage.since),
        );
      }
      this.beforeModelEntryMs = 0;
      this.lateResponseEnd = { at: endedAt, stageMsBefore };
    }
    const since = (at: number | null) =>
      at === null ? null : Math.round(Math.max(0, at - call.dispatchedAt));
    return {
      preDispatchMs: call.preDispatchMs === null ? null : Math.round(call.preDispatchMs),
      timeToFirstTokenMs: since(call.firstContentAt),
      timeToFirstTextMs: since(call.firstTextAt),
      durationMs: since(this.now()),
    };
  }

  private observeProviderFirst(content: ProviderFirstContent, at: number): void {
    if (this.dispatchedAt === null || this.providerFirstRecorded.has(content)) return;
    this.providerFirstRecorded.add(content);
    this.observability.observeHistogram({
      name: "opengeni_model_provider_ttft_seconds",
      help: "Seconds from literal provider dispatch to the first streamed content delta (any = reasoning or text, text = answer text).",
      buckets: STREAM_TTFT_BUCKETS,
      labels: { provider: this.options.provider, content },
      value: Math.max(0, (at - this.dispatchedAt) / 1000),
    });
  }
}

// Batch shapes: sizes are small integers; durations are the append+publish round
// trip the flush performs (sub-ms to a couple seconds under contention).
const STREAM_BATCH_SIZE_BUCKETS = [1, 2, 5, 10, 20, 50, 100, 200, 500];
const STREAM_IO_BUCKETS = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

/** Flush shape of the streaming batcher: how many events coalesced into one flush
 *  (the coalescing win) and how long that flush took (append + publish). */
export function recordBatchFlush(
  observability: Observability,
  input: { events: number; durationSeconds: number },
): void {
  observability.observeHistogram({
    name: "opengeni_stream_batch_flush_events",
    help: "Session events coalesced into one streaming batcher flush.",
    buckets: STREAM_BATCH_SIZE_BUCKETS,
    value: input.events,
  });
  observability.observeHistogram({
    name: "opengeni_stream_batch_flush_duration_seconds",
    help: "Duration in seconds of one streaming batcher flush (append + publish).",
    buckets: STREAM_IO_BUCKETS,
    value: input.durationSeconds,
  });
}

const MODEL_STEP_PHASE_BUCKETS = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30];

/**
 * Opengeni work between two model requests of one stream, measured with local
 * clocks on the side that does it:
 *
 *   - `response_settlement` — consumer: a terminal model response arrived to
 *     the moment the next model request is allowed to proceed (`settle`).
 *   - `response_usage` — the part of settlement that meters the response
 *     (lease renewal, usage and credit recording, the usage event).
 *   - `response_usage_lease`, `response_usage_billing`, `response_usage_cache`,
 *     `response_usage_checkpoint` — the serial parts of `response_usage`:
 *     serving lease renewal, usage and credit recording, the prompt cache
 *     observation, and the usage event with its history checkpoint.
 *   - `response_history` — the part that retains media and reconciles history.
 *   - `settlement_wait` — producer: a model request entered and waited this
 *     long for the previous response's settlement.
 *   - `admission` — producer: the per-request admission revalidation (durable
 *     history checkpoint, subscription source, usage limits).
 *
 * Tool execution runs between a response and the next model entry, in parallel
 * with settlement; only `settlement_wait` and `admission` delay the next
 * request beyond the tools themselves.
 */
export type ResponseUsageStepPhase =
  | "response_usage_lease"
  | "response_usage_billing"
  | "response_usage_cache"
  | "response_usage_checkpoint";

export type ModelStepPhase =
  | "response_settlement"
  | "response_usage"
  | ResponseUsageStepPhase
  | "response_history"
  | "settlement_wait"
  | "admission";

export function recordModelStepPhase(
  observability: Observability,
  input: { provider: string; phase: ModelStepPhase; durationSeconds: number },
): void {
  try {
    observability.observeHistogram({
      name: "opengeni_model_step_phase_duration_seconds",
      help: "Seconds of Opengeni work between model requests of one stream, by phase.",
      buckets: MODEL_STEP_PHASE_BUCKETS,
      labels: { provider: input.provider, phase: input.phase },
      value: Math.max(0, input.durationSeconds),
    });
  } catch {
    // Metrics emission must never affect a model call.
  }
}

/** Latency of the durable `appendSessionEvents` DB write — the write path. A p99
 *  climb here is our Postgres, not the model or NATS. */
export function recordSessionEventAppendLatency(
  observability: Observability,
  input: { durationSeconds: number },
): void {
  observability.observeHistogram({
    name: "opengeni_session_event_append_seconds",
    help: "Duration in seconds of an appendSessionEvents DB write (the durable write path).",
    buckets: STREAM_IO_BUCKETS,
    value: input.durationSeconds,
  });
}

export function sessionEventBatchSizeClass(eventCount: number): string {
  if (!Number.isFinite(eventCount) || eventCount <= 0) return "unknown";
  if (eventCount === 1) return "1";
  if (eventCount <= 5) return "2-5";
  if (eventCount <= 10) return "6-10";
  if (eventCount <= 25) return "11-25";
  if (eventCount <= 50) return "26-50";
  return "51+";
}

/** Bounded database-phase attribution for exact-attempt event appends. */
export function recordSessionEventAppendPhase(
  observability: Observability,
  observation: SessionEventAppendPhaseObservation,
): void {
  observability.observeHistogram({
    name: "opengeni_session_event_append_phase_seconds",
    help: "Duration of one bounded database phase in an exact-attempt session event append.",
    buckets: STREAM_IO_BUCKETS,
    labels: {
      path: "turn_attempt",
      event_class: observation.eventClass,
      batch_size_class: sessionEventBatchSizeClass(observation.eventCount),
      phase: observation.phase,
      outcome: observation.outcome,
    },
    value: Math.max(0, observation.durationSeconds),
  });
}

/** Latency of the best-effort NATS live fan-out — the delivery path. A p99 climb
 *  here (with append healthy) is delivery, not the write path. */
export function recordSessionEventPublishLatency(
  observability: Observability,
  input: { durationSeconds: number },
): void {
  observability.observeHistogram({
    name: "opengeni_session_event_publish_seconds",
    help: "Duration in seconds of the best-effort NATS live fan-out publish (the delivery path).",
    buckets: STREAM_IO_BUCKETS,
    value: input.durationSeconds,
  });
}

// Context tokens per response span a wide range; buckets retain context-pressure
// diagnostics while compaction alerting follows the durable model-aware start.
const MODEL_INPUT_TOKENS_BUCKETS = [
  1_000, 5_000, 10_000, 25_000, 50_000, 100_000, 150_000, 200_000, 300_000, 500_000, 1_000_000,
];

/** Observed input (context) tokens per model response for context-pressure
 *  dashboards and provider diagnostics. */
export function recordModelInputTokens(
  observability: Observability,
  provider: string,
  inputTokens: number,
): void {
  const normalizedInputTokens = modelUsageTokenCountOrNull(inputTokens);
  if (normalizedInputTokens === null || normalizedInputTokens === 0) {
    return;
  }
  observability.observeHistogram({
    name: "opengeni_model_input_tokens",
    help: "Observed input (context) tokens per model response, by provider.",
    buckets: MODEL_INPUT_TOKENS_BUCKETS,
    labels: { provider },
    value: normalizedInputTokens,
  });
}

/** A context compaction successfully completed, by bounded trigger. */
export function recordContextCompaction(
  observability: Observability,
  trigger: ContextCompactionTrigger,
): void {
  observability.incrementCounter({ ...CONTEXT_COMPACTIONS_METRIC, labels: { trigger } });
}

/**
 * A durable context-compaction start, recorded only after the attempt-fenced
 * `compaction.started` transaction commits. This is the model-aware threshold
 * signal; it does not guess from a static token count shared by unlike models.
 */
export function recordContextCompactionStarted(
  observability: Observability,
  trigger: ContextCompactionTrigger,
): void {
  observability.incrementCounter({ ...CONTEXT_COMPACTION_STARTS_METRIC, labels: { trigger } });
}

const MODEL_CONTEXT_CONTRIBUTION_TOKEN_BUCKETS = [1, 8, 32, 128, 512, 2_048, 8_192];

/**
 * Metadata-only Company Brain exposure telemetry. Labels are closed enums and
 * never include tenant ids, record ids, titles, descriptions, or content.
 */
export function recordCompanyBrainContributions(
  observability: Observability,
  receipt: CompanyBrainContributionReceipt,
): void {
  for (const contribution of receipt.contributions) {
    const labels = {
      category: contribution.category,
      source: contribution.source,
      inclusion_reason: contribution.inclusionReason,
      authority_scope: contribution.authorityScope,
      session_role: receipt.sessionRole,
      memory_prompt_mode: receipt.memoryPromptMode,
    };
    observability.incrementCounter({
      name: "opengeni_model_context_contributions_total",
      help: "Agent Knowledge contributions exposed to a model, by bounded reason and authority.",
      labels,
    });
    observability.observeHistogram({
      name: "opengeni_model_context_contribution_estimated_tokens",
      help: "Estimated tokens per model-visible Agent Knowledge contribution.",
      buckets: MODEL_CONTEXT_CONTRIBUTION_TOKEN_BUCKETS,
      labels,
      value: contribution.estimatedTokens,
    });
  }
}

// ── Prompt-cache efficiency ─────────────────────────────────────────────────
// Per model-call prompt-cache signal, provider-labelled only (bounded
// cardinality — never a session id or account). `cached_tokens` is the slice of
// the prompt the provider served from its prompt cache; the ratio cached/prompt
// is the efficiency of that call. The account-switch hypothesis (a codex account
// rotation cold-starts the provider's per-account prompt cache) is tested from
// the per-call STRUCTURED LOG below — the account id is unbounded, so it is
// hashed into a log field and NEVER a Prometheus label.

// The hit ratio lives in [0, 1]; bucket tighter around the alerting threshold so
// a p50 near 40% resolves. The default duration buckets (to 3600) would collapse
// every ratio into the first bucket.
const MODEL_CACHE_HIT_RATIO_BUCKETS = [
  0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 0.99, 1,
];

/**
 * Prompt-cache efficiency of one model response, by provider. Reads from the SAME
 * usage frame that feeds input-token accounting, so the two are always consistent:
 *   - `opengeni_model_cached_tokens_total{provider}` — cumulative prompt tokens the
 *     provider served from cache. Advanced only when >0, so a provider that never
 *     reports cached tokens contributes nothing rather than phantom zero-increments.
 *   - `opengeni_model_cache_write_tokens_total{provider}` — cumulative tokens a
 *     reporting provider wrote into its prompt cache. Absent telemetry contributes
 *     nothing; in particular, Codex subscription usage does not currently expose it.
 *   - `opengeni_model_cache_hit_ratio{provider}` — cached/prompt for the call,
 *     observed only when prompt tokens are known (>0) AND cached tokens are reported.
 *     A reported cached-token zero records a real 0%; absent/null telemetry remains
 *     unknown and must not fabricate a low-cache signal.
 *   - `opengeni_model_cache_read_telemetry_total{provider,status}` — one bounded
 *     availability observation per authoritative call: `reported`, `missing` (the
 *     call reported token usage but left out the cached-token field) or
 *     `no_usage` (the call reported no token usage at all, for example a
 *     terminal response without a usage object, which the SDK turns into zeros).
 *     A call without any usage says nothing about the provider's cache fields.
 * Invalid, fractional, unsafe, or over-contract token telemetry is rejected. A call
 * with no prompt tokens has no ratio (skipped).
 */
export function recordModelCacheTokens(
  observability: Observability,
  provider: string,
  input: {
    cachedTokens: number | null | undefined;
    cacheWriteTokens?: number | null | undefined;
    promptTokens: number | null | undefined;
    /**
     * False when the call reported no token usage at all (no counts, nothing
     * rejected). Counted as `no_usage`, never as a missing cache field.
     */
    usageReported?: boolean;
  },
): void {
  const cached = modelUsageTokenCountOrNull(input.cachedTokens);
  const cacheWrite = modelUsageTokenCountOrNull(input.cacheWriteTokens);
  const prompt = modelUsageTokenCountOrNull(input.promptTokens);
  const noUsage = cached === null && input.usageReported === false;
  incrementBoundedModelCacheCounter(observability, {
    name: "opengeni_model_cache_read_telemetry_total",
    help: "Authoritative model calls with reported, missing or no-usage cache-read telemetry, by provider.",
    provider,
    labels: {
      provider,
      status: noUsage ? "no_usage" : cached === null ? "missing" : "reported",
    },
    amount: 1,
  });
  if (cached !== null && cached > 0) {
    incrementBoundedModelCacheCounter(observability, {
      name: "opengeni_model_cached_tokens_total",
      help: "Total prompt tokens served from the provider's prompt cache, by provider.",
      provider,
      labels: { provider },
      amount: cached,
    });
  }
  if (cacheWrite !== null && cacheWrite > 0) {
    incrementBoundedModelCacheCounter(observability, {
      name: "opengeni_model_cache_write_tokens_total",
      help: "Total prompt tokens written to the provider's prompt cache, by provider.",
      provider,
      labels: { provider },
      amount: cacheWrite,
    });
  }
  if (cached !== null && prompt !== null && prompt > 0) {
    observability.observeHistogram({
      name: "opengeni_model_cache_hit_ratio",
      help: "Per-call prompt-cache hit ratio (cached/prompt tokens) by provider.",
      buckets: MODEL_CACHE_HIT_RATIO_BUCKETS,
      labels: { provider },
      // Clamp to [0, 1]: a provider that (rarely) reports cached >= prompt must
      // not skew the histogram past 1.0.
      value: Math.min(1, cached / prompt),
    });
  }
}

function incrementBoundedModelCacheCounter(
  observability: Observability,
  input: {
    name: string;
    help: string;
    provider: string;
    labels: Record<string, string>;
    amount: number;
  },
): void {
  const totals = modelCacheCounterTotals.get(observability) ?? new Map<string, number>();
  if (!modelCacheCounterTotals.has(observability)) {
    modelCacheCounterTotals.set(observability, totals);
  }
  const labelKey = Object.entries(input.labels)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join(",");
  const key = `${input.name}:${labelKey}`;
  const current = totals.get(key) ?? 0;
  if (input.amount > MAX_MODEL_CACHE_COUNTER_TOTAL - current) {
    observability.warn("model cache metric cumulative limit reached", {
      provider: input.provider,
      metric: input.name,
    });
    return;
  }
  observability.incrementCounter({
    name: input.name,
    help: input.help,
    labels: input.labels,
    amount: input.amount,
  });
  totals.set(key, current + input.amount);
}

function nonnegativeFinite(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function requiredTemporalNumber(
  value: unknown,
  field: string,
  options: { integer?: boolean } = {},
): number {
  if (value === null || value === undefined) {
    throw new Error(`Temporal stats omitted required ${field}`);
  }
  // protobuf Long is supported through its string representation. Refuse JS
  // coercions (booleans, arrays, blanks) and hostile toString implementations.
  let raw: unknown = value;
  try {
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) raw = raw.toString();
  } catch {
    throw new Error(`Temporal stats returned invalid ${field}`);
  }
  const parsed =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)
        ? Number(raw)
        : Number.NaN;
  if (
    !Number.isFinite(parsed) ||
    parsed < 0 ||
    (options.integer && !Number.isSafeInteger(parsed))
  ) {
    throw new Error(`Temporal stats returned invalid ${field}`);
  }
  return parsed;
}

function optionalTemporalNumber(
  value: unknown,
  field: string,
  options: { integer?: boolean } = {},
): number {
  return value === null || value === undefined ? 0 : requiredTemporalNumber(value, field, options);
}

/**
 * An opaque, stable, non-reversible tag for a codex credential (account) — the
 * per-call log dimension the account-switch hypothesis correlates against. It is
 * a hash of the NON-SECRET credential ROW id (never a token/bearer), truncated so
 * it is short in logs while still distinguishing a handful of accounts without
 * collision. A null/absent credential (non-codex turn, no active account) tags as
 * "none" so the field is always present and never leaks an id verbatim.
 */
export function stableAccountHash(credentialId: string | null | undefined): string {
  if (!credentialId) {
    return "none";
  }
  return createHash("sha256").update(credentialId).digest("hex").slice(0, 12);
}

/**
 * The per-call account dimensions for the usage log: the opaque serving-account
 * tag and whether that account CHANGED versus the session's previous call. Within
 * one turn the serving credential is fixed, so a switch can only surface on the
 * turn's FIRST call (compared against the session's durably-recorded prior
 * credential); later calls in the same turn report `false`. A switch is reported
 * only when there was a KNOWN prior account that differs — a session's very first
 * call (no prior) is a cold start, not a switch.
 */
export function modelCallAccountContext(input: {
  servingCredentialId: string | null;
  priorSessionCredentialId: string | null;
  isFirstCallOfTurn: boolean;
}): { servingAccountHash: string; accountChangedFromPrevCall: boolean } {
  const accountChangedFromPrevCall =
    input.isFirstCallOfTurn &&
    input.servingCredentialId !== null &&
    input.priorSessionCredentialId !== null &&
    input.priorSessionCredentialId !== input.servingCredentialId;
  return {
    servingAccountHash: stableAccountHash(input.servingCredentialId),
    accountChangedFromPrevCall,
  };
}

export type CodeSearchCallOutcome =
  | "completed"
  | "decision_unavailable"
  | "decision_rejected"
  | "workspace_unavailable"
  | "invalid_arguments"
  | "breaker_open"
  | "cancelled"
  | "failed";

/** One code-search call and the typed decision inference it used. */
export function recordCodeSearchCall(
  observability: Observability,
  input: {
    outcome: CodeSearchCallOutcome;
    durationSeconds: number;
    decisionRequests: number;
    decisionCostUsd: number | null;
  },
): void {
  observability.incrementCounter({
    name: "opengeni_code_search_calls_total",
    help: "Decision-model-backed code_search tool calls by outcome.",
    labels: { outcome: input.outcome },
  });
  observability.observeHistogram({
    name: "opengeni_code_search_duration_seconds",
    help: "Wall time of one code_search tool call.",
    buckets: [0.5, 1, 2, 4, 8, 15, 30, 60],
    labels: { outcome: input.outcome },
    value: Math.max(0, input.durationSeconds),
  });
  if (input.decisionRequests > 0) {
    observability.incrementCounter({
      name: "opengeni_code_search_decision_requests_total",
      help: "Typed decision requests made by code_search.",
      amount: input.decisionRequests,
    });
  }
  if (input.decisionCostUsd !== null && input.decisionCostUsd > 0) {
    observability.incrementCounter({
      name: "opengeni_code_search_decision_cost_micro_usd_total",
      help: "Known decision cost of code_search, in micro-USD; usage events identify estimates.",
      amount: Math.round(input.decisionCostUsd * 1_000_000),
    });
  }
}

/**
 * One skill_read call. Labels are closed sets: `skill` is a built-in id or
 * `custom` for every other Skill, so tenant Skill ids, names, and requested
 * identifiers never become labels. `source` is `unknown` when the read was
 * refused before a Skill resolved.
 */
export function recordSkillRead(
  observability: Observability,
  read: {
    caller: "model" | "codemode";
    kind: SkillReadKind;
    source: SkillUseSource | null;
    /** The resolved Skill id, or the requested identifier when none resolved. */
    skill: string;
  },
): void {
  observability.incrementCounter({
    name: "opengeni_skill_reads_total",
    help: "skill_read calls by Skill source, built-in Skill id (custom for any other Skill), result kind, and caller.",
    labels: {
      source: read.source ?? "unknown",
      skill: skillReadMetricLabel(read.source, read.skill),
      kind: read.kind,
      caller: read.caller,
    },
  });
}

/**
 * One skill_checkout call. Labels are closed sets and never carry Skill ids,
 * names, or paths. Phases that did not run are not observed.
 */
export function recordSkillCheckout(
  observability: Observability,
  checkout: {
    outcome: "written" | "unchanged" | "refused" | "failed";
    selection: "all" | "paths";
    written: number;
    unchanged: number;
    resolveSeconds: number | null;
    sandboxSeconds: number | null;
    writeSeconds: number | null;
    totalSeconds: number;
  },
): void {
  observability.incrementCounter({
    name: "opengeni_skill_checkouts_total",
    help: "skill_checkout calls by outcome and whether they selected specific paths.",
    labels: { outcome: checkout.outcome, selection: checkout.selection },
  });
  const phases = [
    ["resolve", checkout.resolveSeconds],
    ["sandbox", checkout.sandboxSeconds],
    ["write", checkout.writeSeconds],
    ["total", checkout.totalSeconds],
  ] as const;
  for (const [phase, seconds] of phases) {
    if (seconds === null) continue;
    observability.observeHistogram({
      name: "opengeni_skill_checkout_duration_seconds",
      help: "Wall time of skill_checkout phases: resolve (authority and Skill read), sandbox (filesystem handle, including lazy box start), write (batched file write), and total.",
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8, 15, 30, 60],
      labels: { phase, outcome: checkout.outcome },
      value: Math.max(0, seconds),
    });
  }
  for (const [result, amount] of [
    ["written", checkout.written],
    ["unchanged", checkout.unchanged],
  ] as const) {
    if (amount <= 0) continue;
    observability.incrementCounter({
      name: "opengeni_skill_checkout_files_total",
      help: "Files skill_checkout wrote or found already present with the same content.",
      labels: { result },
      amount,
    });
  }
}

function skillReadMetricLabel(source: SkillUseSource | null, skill: string): string {
  if (source !== null && source !== "builtin") return "custom";
  // A refused read may name a built-in by its plain name.
  for (const candidate of source === null ? [skill, `builtin:${skill}`] : [skill]) {
    const parsed = BundledSkillId.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  return "custom";
}
