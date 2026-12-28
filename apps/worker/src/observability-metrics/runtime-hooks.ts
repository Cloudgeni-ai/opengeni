import { errorCodeToJSON } from "@opengeni/agent-proto";
import { SandboxBackend } from "@opengeni/contracts";
import {
  type EventBusOptions,
  type EventLogger,
  natsClusterServersGauge,
  natsRecoveryCounter,
  natsSubscriptionMessageDropCounter,
  natsSubscriptionTerminationCounter,
} from "@opengeni/events";
import {
  type AttributeValue,
  type Attributes,
  type Observability,
  failureOrigin,
  isCustomerEndpointMetricProvider,
  isCustomerManagedMetricProvider,
} from "@opengeni/observability";
import {
  MCP_TOOL_CALL_GROUP_RESULTS,
  MCP_TOOL_CHAT_GROUPS,
  MCP_TOOL_METRIC_EXTERNAL_LABEL,
  MCP_TOOL_SERVER_GROUPS,
  type RuntimeMetricsHooks,
  SANDBOX_OPERATION_PURPOSES,
  SELFHOSTED_INFRASTRUCTURE_FAULT_CLASSES,
  type SelfhostedOpObservation,
  type SelfhostedOpObserver,
  WORKSPACE_ARCHIVE_TRANSFER_PURPOSES,
  WORKSPACE_CAPTURE_SKIP_REASONS,
  isMcpToolMetricLabel,
  mcpServerOriginLabel,
} from "@opengeni/runtime";
import { completedOperationSpan } from "./values";
import {
  MCP_LIFECYCLE_OPERATIONS_METRIC,
  MCP_TOOL_CALL_GROUPS_METRIC,
  MCP_TOOL_CALLS_METRIC,
} from "./worker-outcomes";

/** Logger plus the closed-label subscription-termination, message-drop and recovery counters and cluster gauge for NATS connections. */
export function observabilityEventBusOptions(
  observability: Observability,
): Pick<
  EventBusOptions,
  | "logger"
  | "onSubscriptionTerminated"
  | "onSubscriptionMessageDropped"
  | "onRecovery"
  | "onClusterServers"
> {
  return {
    logger: observabilityEventLogger(observability),
    onSubscriptionTerminated: natsSubscriptionTerminationCounter(observability),
    onSubscriptionMessageDropped: natsSubscriptionMessageDropCounter(observability),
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
    onMcpToolCall: ({ outcome, tool, durationSeconds, origin, group }) => {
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
      if (
        group &&
        safeOrigin === "platform" &&
        MCP_TOOL_SERVER_GROUPS.includes(group.server) &&
        MCP_TOOL_CHAT_GROUPS.includes(group.chat) &&
        MCP_TOOL_CALL_GROUP_RESULTS.includes(group.result)
      ) {
        observability.incrementCounter({
          ...MCP_TOOL_CALL_GROUPS_METRIC,
          labels: { server_group: group.server, chat_group: group.chat, result: group.result },
        });
      }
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
