// The global schedule performs only bounded inventory/maintenance work and
// starts one durable child per exact (workspace, group, epoch). Provider I/O is
// therefore parallel at the Temporal worker's activity-concurrency limit; one
// slow snapshot can delay only its own box, never the global reaper or a sibling.

import {
  ParentClosePolicy,
  WorkflowIdReusePolicy,
  log,
  proxyActivities,
  startChild,
  uuid4,
  workflowInfo,
} from "@temporalio/workflow";
import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";
import type * as activities from "../activities";
import {
  SANDBOX_REAPER_MAINTENANCE_WORKFLOW_ID,
  sandboxDrainWorkflowId,
  sandboxIdleCheckpointWorkflowId,
  sandboxLifecycleTaskQueue,
  type SandboxDrainActivityInput,
  type SandboxDrainTimeoutClass,
  type SandboxDrainWorkflowInput,
  type SandboxIdleCheckpointWorkflowInput,
  type SandboxLeaseSweepMaintenanceInput,
} from "../sandbox-reaper-contract";
import { errorMessage } from "@opengeni/contracts/values";

function lifecycleTaskQueue(): string {
  return sandboxLifecycleTaskQueue(workflowInfo().taskQueue);
}

function sweepActivities() {
  return proxyActivities<Pick<typeof activities, "prepareSandboxLeaseSweep">>({
    taskQueue: lifecycleTaskQueue(),
    ...WORKFLOW_ACTIVITY_OPTIONS.prepareSandboxLeaseSweep,
  });
}

function maintenanceActivity() {
  return proxyActivities<Pick<typeof activities, "maintainSandboxLeaseSweep">>({
    taskQueue: lifecycleTaskQueue(),
    ...WORKFLOW_ACTIVITY_OPTIONS.maintainSandboxLeaseSweep,
  });
}

function idleCheckpointInventoryActivity() {
  return proxyActivities<Pick<typeof activities, "listIdleSandboxCheckpoints">>({
    taskQueue: lifecycleTaskQueue(),
    ...WORKFLOW_ACTIVITY_OPTIONS.listIdleSandboxCheckpoints,
  });
}

function idleCheckpointActivity(timeoutClass: SandboxDrainTimeoutClass) {
  return proxyActivities<Pick<typeof activities, "checkpointIdleSandboxLease">>({
    taskQueue: lifecycleTaskQueue(),
    ...(timeoutClass === "fast"
      ? WORKFLOW_ACTIVITY_OPTIONS.checkpointIdleSandboxLeaseFast
      : WORKFLOW_ACTIVITY_OPTIONS.checkpointIdleSandboxLeaseExtended),
  });
}

function drainActivity(timeoutClass: SandboxDrainTimeoutClass) {
  return proxyActivities<Pick<typeof activities, "drainSandboxLease">>({
    taskQueue: lifecycleTaskQueue(),
    ...(timeoutClass === "fast"
      ? WORKFLOW_ACTIVITY_OPTIONS.drainSandboxLeaseFast
      : WORKFLOW_ACTIVITY_OPTIONS.drainSandboxLeaseExtended),
  });
}

// This proxy and workflow deliberately preserve the exact pre-refactor
// ScheduleActivity command. A patch marker would let a new binary replay old
// histories, but an old binary could not replay a history first executed by a
// new worker during a rolling deployment. Routing happens inside the activity,
// where changing implementation is safe and mixed old/new workers remain valid.
const legacyReaperActivity = proxyActivities<Pick<typeof activities, "reapSandboxLeases">>(
  WORKFLOW_ACTIVITY_OPTIONS.reapSandboxLeases,
);

export async function sandboxDrainWorkflow(input: SandboxDrainWorkflowInput): Promise<void> {
  const activityInput: SandboxDrainActivityInput = {
    ...input,
    operationId: uuid4(),
  };
  await drainActivity(input.timeoutClass).drainSandboxLease(activityInput);
}

/** Checkpoint one warm box between turns (see checkpointIdleSandboxLease).
 * Failure is not fatal: the next sweep lists the box again when it is due. */
export async function sandboxIdleCheckpointWorkflow(
  input: SandboxIdleCheckpointWorkflowInput,
): Promise<void> {
  try {
    await idleCheckpointActivity(input.timeoutClass).checkpointIdleSandboxLease(input);
  } catch (error) {
    log.warn("sandbox idle checkpoint deferred to a later sweep", {
      workspaceId: input.target.workspaceId,
      sandboxGroupId: input.target.sandboxGroupId,
      leaseEpoch: input.target.leaseEpoch,
      error: errorMessage(error),
    });
  }
}

/** Idle checkpoint sweep, started from the same tick as the drain inventory
 * but as its own workflow type, so the V2 drain workflow's command history is
 * unchanged across a rolling deploy. Inventory is DB only; each exact box gets
 * one durable child per lease epoch, and a still-running child for that epoch
 * is the coalesced capture. */
export async function sandboxIdleCheckpointSweepWorkflow(): Promise<void> {
  const { targets, timeoutClass } =
    await idleCheckpointInventoryActivity().listIdleSandboxCheckpoints();
  await Promise.all(
    targets.map(async (target) => {
      try {
        await startChild(sandboxIdleCheckpointWorkflow, {
          workflowId: sandboxIdleCheckpointWorkflowId(target),
          taskQueue: lifecycleTaskQueue(),
          workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
          parentClosePolicy: ParentClosePolicy.ABANDON,
          args: [{ target, timeoutClass }],
        });
      } catch (error) {
        if (alreadyRunningChild(error)) return;
        log.warn("sandbox idle checkpoint child start deferred to a later sweep", {
          workspaceId: target.workspaceId,
          sandboxGroupId: target.sandboxGroupId,
          leaseEpoch: target.leaseEpoch,
          error: errorMessage(error),
        });
      }
    }),
  );
}

/** Ancillary billing/reconciliation/GC is durable but never allowed to hold the
 * fixed-ID inventory workflow open behind a provider backlog. One singleton
 * maintenance child may queue on the lifecycle workers while every schedule
 * tick remains free to inventory and dispatch newly-drainable boxes. */
export async function sandboxReaperMaintenanceWorkflow(
  input: SandboxLeaseSweepMaintenanceInput,
): Promise<void> {
  try {
    await maintenanceActivity().maintainSandboxLeaseSweep(input);
  } catch (error) {
    // The next Schedule tick starts another singleton after this run closes.
    // Drain children were already made durable before this workflow was started.
    log.warn("sandbox reaper maintenance deferred to a later sweep", {
      error: errorMessage(error),
    });
  }
}

function alreadyRunningChild(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const record = current as { name?: unknown; cause?: unknown };
    if (record.name === "WorkflowExecutionAlreadyStartedError") return true;
    current = record.cause;
  }
  return false;
}

export async function sandboxReaperWorkflow(): Promise<void> {
  await legacyReaperActivity.reapSandboxLeases();
}

export async function sandboxReaperWorkflowV2(): Promise<void> {
  const sweep = sweepActivities();
  const plan = await sweep.prepareSandboxLeaseSweep();
  const starts = await Promise.all(
    plan.drainable.map(async (target) => {
      try {
        await startChild(sandboxDrainWorkflow, {
          workflowId: sandboxDrainWorkflowId(target),
          taskQueue: lifecycleTaskQueue(),
          workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
          parentClosePolicy: ParentClosePolicy.ABANDON,
          args: [
            {
              target,
              timeoutClass: plan.timeoutClass,
              snapshotTimeoutMs: plan.snapshotTimeoutMs,
              captureTimeoutMs: plan.captureTimeoutMs,
            },
          ],
        });
        return "started" as const;
      } catch (error) {
        if (alreadyRunningChild(error)) return "already_running" as const;
        log.error("sandbox reaper child start failed", {
          workspaceId: target.workspaceId,
          sandboxGroupId: target.sandboxGroupId,
          leaseEpoch: target.leaseEpoch,
          instanceId: target.instanceId,
          error: errorMessage(error),
        });
        return "failed" as const;
      }
    }),
  );
  try {
    await startChild(sandboxReaperMaintenanceWorkflow, {
      workflowId: SANDBOX_REAPER_MAINTENANCE_WORKFLOW_ID,
      taskQueue: lifecycleTaskQueue(),
      workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
      parentClosePolicy: ParentClosePolicy.ABANDON,
      args: [
        {
          examined: plan.drainable.length,
          started: starts.filter((outcome) => outcome === "started").length,
          alreadyRunning: starts.filter((outcome) => outcome === "already_running").length,
          startFailed: starts.filter((outcome) => outcome === "failed").length,
          rotationsRequested: plan.rotationsRequested,
        },
      ],
    });
  } catch (error) {
    if (alreadyRunningChild(error)) return;
    // Every drain child is already durable and this inventory workflow still
    // completes, so the next Schedule tick can retry maintenance independently.
    log.warn("sandbox reaper maintenance child start deferred to next sweep", {
      error: errorMessage(error),
    });
  }
}
