// Shared with the Postgres orchestrator's step policies.
export {
  SANDBOX_DRAIN_EXTENDED_ACTIVITY_TIMEOUT_MS,
  SANDBOX_DRAIN_FAST_ACTIVITY_TIMEOUT_MS,
  SANDBOX_REAPER_ACTIVITY_HEARTBEAT_TIMEOUT_MS,
  SANDBOX_REAPER_SCAN_ACTIVITY_TIMEOUT_MS,
} from "@opengeni/core/workflow-activity-options";
import {
  SANDBOX_DRAIN_EXTENDED_ACTIVITY_TIMEOUT_MS,
  SANDBOX_DRAIN_FAST_ACTIVITY_TIMEOUT_MS,
} from "@opengeni/core/workflow-activity-options";
export const SANDBOX_DRAIN_SETTLEMENT_MARGIN_MS = 60_000;
export const SANDBOX_REAPER_ACTIVITY_HEARTBEAT_INTERVAL_MS = 5_000;
// Backoff between FULL drain snapshot attempts after a settled failure of the
// same lease epoch: 30 s, doubling, capped at 10 min. Retries that only find an
// earlier snapshot still in flight keep Temporal's short retry interval.
export const SANDBOX_DRAIN_CAPTURE_RETRY_BASE_DELAY_MS = 30_000;
export const SANDBOX_DRAIN_CAPTURE_RETRY_MAX_DELAY_MS = 10 * 60_000;

/** Delay before the next full drain snapshot after `failures` consecutive
 * settled failures of one lease epoch. Zero when nothing has failed. */
export function sandboxDrainCaptureRetryDelayMs(failures: number): number {
  if (!Number.isSafeInteger(failures) || failures <= 0) return 0;
  return Math.min(
    SANDBOX_DRAIN_CAPTURE_RETRY_MAX_DELAY_MS,
    SANDBOX_DRAIN_CAPTURE_RETRY_BASE_DELAY_MS * 2 ** Math.min(failures - 1, 16),
  );
}
// Match the DB inventory's fair 500-row bound so one sweep never discovers a
// due box and then needlessly defers it for another schedule period. Five
// hundred small StartChild commands remain far below Temporal history limits;
// actual provider I/O stays bounded by worker activity concurrency.
export const SANDBOX_REAPER_CHILD_DISPATCH_LIMIT = 500;
export const SANDBOX_REAPER_V2_WORKFLOW_ID = "opengeni-sandbox-lease-reaper-v2";
export const SANDBOX_REAPER_MAINTENANCE_WORKFLOW_ID = "opengeni-sandbox-lease-maintenance-v1";

// A protocol-specific queue is the rolling-deploy compatibility boundary for
// the split reaper activities. An old control worker polls only the base queue,
// so it can replay already-started legacy workflows but can never receive a new
// activity type that its binary does not register.
export const SANDBOX_LIFECYCLE_TASK_QUEUE_SUFFIX = "-sandbox-lifecycle-v1";

export function sandboxLifecycleTaskQueue(baseTaskQueue: string): string {
  return baseTaskQueue.endsWith(SANDBOX_LIFECYCLE_TASK_QUEUE_SUFFIX)
    ? baseTaskQueue
    : `${baseTaskQueue}${SANDBOX_LIFECYCLE_TASK_QUEUE_SUFFIX}`;
}

export type SandboxDrainTimeoutClass = "fast" | "extended";

export type SandboxDrainTarget = {
  workspaceId: string;
  sandboxGroupId: string;
  instanceId: string | null;
  leaseEpoch: number;
};

export type SandboxDrainActivityInput = {
  target: SandboxDrainTarget;
  timeoutClass: SandboxDrainTimeoutClass;
  /** Provider operation budget frozen when the durable child is created. A
   * rolling config change cannot make an existing fast child retry forever. */
  snapshotTimeoutMs: number;
  captureTimeoutMs: number;
  /** Stable logical teardown operation; every Temporal activity retry keeps it
   * while receiving a distinct exact capture-attempt id. */
  operationId: string;
};

export type SandboxDrainWorkflowInput = Omit<SandboxDrainActivityInput, "operationId">;

export type SandboxLeaseSweepMaintenanceInput = {
  examined: number;
  started: number;
  alreadyRunning: number;
  startFailed: number;
  rotationsRequested: number;
};

/** One warm box an idle checkpoint child captures. */
export type SandboxIdleCheckpointTarget = {
  workspaceId: string;
  sandboxGroupId: string;
  instanceId: string;
  leaseEpoch: number;
};

export type SandboxIdleCheckpointActivityInput = {
  target: SandboxIdleCheckpointTarget;
  /** Frozen with the child, like a drain's, so the activity outlives its
   * own provider capture budget. */
  timeoutClass: SandboxDrainTimeoutClass;
};

export type SandboxIdleCheckpointWorkflowInput = SandboxIdleCheckpointActivityInput;

/** Inventory result of one idle checkpoint sweep. */
export type SandboxIdleCheckpointPlan = {
  targets: SandboxIdleCheckpointTarget[];
  timeoutClass: SandboxDrainTimeoutClass;
};

/** Fixed id of the idle checkpoint sweep: one inventory at a time, started
 * from the same tick as the drain inventory. */
export const SANDBOX_IDLE_CHECKPOINT_SWEEP_WORKFLOW_ID = "opengeni-sandbox-idle-checkpoints-v1";

/** One child per exact lease epoch: a sweep that finds the previous child
 * still running coalesces into it instead of starting a second capture. */
export function sandboxIdleCheckpointWorkflowId(target: SandboxIdleCheckpointTarget): string {
  return `sandbox-idle-checkpoint:${target.workspaceId}:${target.sandboxGroupId}:${target.leaseEpoch}`;
}

export function sandboxDrainTimeoutClass(captureTimeoutMs: number): SandboxDrainTimeoutClass {
  return captureTimeoutMs + SANDBOX_DRAIN_SETTLEMENT_MARGIN_MS <
    SANDBOX_DRAIN_FAST_ACTIVITY_TIMEOUT_MS
    ? "fast"
    : "extended";
}

export function sandboxDrainActivityTimeoutMs(timeoutClass: SandboxDrainTimeoutClass): number {
  return timeoutClass === "fast"
    ? SANDBOX_DRAIN_FAST_ACTIVITY_TIMEOUT_MS
    : SANDBOX_DRAIN_EXTENDED_ACTIVITY_TIMEOUT_MS;
}

export function sandboxDrainWorkflowId(target: SandboxDrainTarget): string {
  return `sandbox-drain:${target.workspaceId}:${target.sandboxGroupId}:${target.leaseEpoch}`;
}
