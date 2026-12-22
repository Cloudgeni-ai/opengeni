import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";
import { describe, expect, test } from "bun:test";
import { sandboxArchiveCaptureTimeoutMs, sandboxLifecycleTransitionWaitMs } from "@opengeni/config";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandboxLeaseActivities } from "../src/activities/sandbox-lease";
import type { ActivityServices } from "../src/activities/types";
import {
  assertSandboxDrainInputTiming,
  assertSandboxReaperActivityTimeout,
  sandboxDrainTiming,
} from "../src/sandbox-reaper-timeout";
import { sandboxDrainCaptureId } from "../src/activities/sandbox-lease/drain-capture";
import {
  SANDBOX_DRAIN_EXTENDED_ACTIVITY_TIMEOUT_MS,
  SANDBOX_DRAIN_FAST_ACTIVITY_TIMEOUT_MS,
  SANDBOX_DRAIN_SETTLEMENT_MARGIN_MS,
  SANDBOX_REAPER_ACTIVITY_HEARTBEAT_INTERVAL_MS,
  SANDBOX_REAPER_ACTIVITY_HEARTBEAT_TIMEOUT_MS,
  SANDBOX_REAPER_CHILD_DISPATCH_LIMIT,
  SANDBOX_REAPER_MAINTENANCE_WORKFLOW_ID,
  SANDBOX_REAPER_SCAN_ACTIVITY_TIMEOUT_MS,
  sandboxDrainActivityTimeoutMs,
  sandboxDrainTimeoutClass,
  sandboxDrainWorkflowId,
  sandboxIdleCheckpointWorkflowId,
  sandboxLifecycleTaskQueue,
  SANDBOX_IDLE_CHECKPOINT_SWEEP_WORKFLOW_ID,
} from "../src/sandbox-reaper-contract";

describe("sandbox reaper per-box timeout contract", () => {
  test("normal captures use the short per-box activity", () => {
    const settings = { sandboxSnapshotTimeoutMs: 60_000 };
    const timing = sandboxDrainTiming(settings);

    expect(timing).toEqual({
      snapshotTimeoutMs: settings.sandboxSnapshotTimeoutMs,
      captureTimeoutMs: sandboxArchiveCaptureTimeoutMs(settings),
      timeoutClass: "fast",
      activityTimeoutMs: SANDBOX_DRAIN_FAST_ACTIVITY_TIMEOUT_MS,
    });
    expect(timing.captureTimeoutMs + SANDBOX_DRAIN_SETTLEMENT_MARGIN_MS).toBeLessThan(
      timing.activityTimeoutMs,
    );
    expect(() => assertSandboxReaperActivityTimeout(settings)).not.toThrow();
  });

  test("only an unusually large capture gets the isolated extended budget", () => {
    const settings = {
      sandboxSnapshotTimeoutMs: 60_000,
      sandboxDrainSnapshotTimeoutMs: 30 * 60_000,
    };
    const timing = sandboxDrainTiming(settings);

    expect(timing.captureTimeoutMs).toBe(30 * 60_000 + 10_000);
    expect(timing.timeoutClass).toBe("extended");
    expect(timing.activityTimeoutMs).toBe(SANDBOX_DRAIN_EXTENDED_ACTIVITY_TIMEOUT_MS);
    expect(() => assertSandboxReaperActivityTimeout(settings)).not.toThrow();
    expect(settings.sandboxSnapshotTimeoutMs).toBe(60_000);
    expect(sandboxDrainTimeoutClass(60_000)).toBe("fast");
    expect(sandboxDrainActivityTimeoutMs("extended")).toBe(
      SANDBOX_DRAIN_EXTENDED_ACTIVITY_TIMEOUT_MS,
    );
  });

  test("a child freezes a self-consistent provider budget across redeploys", () => {
    expect(() =>
      assertSandboxDrainInputTiming({
        timeoutClass: "fast",
        snapshotTimeoutMs: 60_000,
        captureTimeoutMs: 120_000,
      }),
    ).not.toThrow();
    // This is intentionally not the formula the current binary derives from a
    // 60s provider budget. A durable child freezes both values; a later binary
    // validates their safety relationship instead of re-deriving old input.
    expect(() =>
      assertSandboxDrainInputTiming({
        timeoutClass: "fast",
        snapshotTimeoutMs: 60_000,
        captureTimeoutMs: 100_000,
      }),
    ).not.toThrow();
    expect(() =>
      assertSandboxDrainInputTiming({
        timeoutClass: "fast",
        snapshotTimeoutMs: 10 * 60_000,
        captureTimeoutMs: 120_000,
      }),
    ).toThrow("inconsistent with the fast activity budget");
    expect(() =>
      assertSandboxDrainInputTiming({
        timeoutClass: "extended",
        snapshotTimeoutMs: 60 * 60_000,
        captureTimeoutMs: 60 * 60_000,
      }),
    ).toThrow("timeout values are invalid");
    expect(() =>
      assertSandboxDrainInputTiming({
        timeoutClass: "extended",
        snapshotTimeoutMs: 59 * 60_000,
        captureTimeoutMs: 61 * 60_000,
      }),
    ).toThrow("timeout values are invalid");
  });

  test("a rolling config change can leave a caller budget below the frozen child budget", () => {
    const childTiming = sandboxDrainTiming({
      sandboxSnapshotTimeoutMs: 60_000,
      sandboxDrainSnapshotTimeoutMs: 30 * 60_000,
    });
    const loweredCallerWaitMs = sandboxLifecycleTransitionWaitMs({
      sandboxSnapshotTimeoutMs: 60_000,
      sandboxLeaseReaperPeriodMs: 30_000,
    });

    expect(loweredCallerWaitMs).toBe(110_000);
    expect(childTiming.captureTimeoutMs).toBe(30 * 60_000 + 10_000);
    expect(loweredCallerWaitMs).toBeLessThan(childTiming.captureTimeoutMs);
    expect(() => assertSandboxDrainInputTiming(childTiming)).not.toThrow();
  });

  test("every lifecycle caller reaches both deadline-aware database wait loops", () => {
    const callerFiles = [
      "../../../packages/core/src/sandbox/routing.ts",
      "../src/sandbox-routing.ts",
      "../src/sandbox-resume.ts",
      "../src/activities/rig-verification.ts",
      "../src/activities/agent-turn/sandbox-runtime.ts",
      "../../../apps/api/src/sandbox/channel-a.ts",
      "../../../apps/api/src/sandbox/viewer.ts",
    ];
    const callerSources = callerFiles.map((path) =>
      readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8"),
    );
    const waitCallCount = callerSources.reduce(
      (count, source) =>
        count + (source.match(/captureWaitMs: sandboxLifecycleTransitionWaitMs\(/gu)?.length ?? 0),
      0,
    );
    expect(waitCallCount).toBe(9);

    const dbSandboxDirectory = fileURLToPath(
      new URL("../../../packages/db/src/sandbox/", import.meta.url),
    );
    const dbSource = readdirSync(dbSandboxDirectory)
      .filter((name) => name.endsWith(".ts"))
      .map((name) => readFileSync(join(dbSandboxDirectory, name), "utf8"))
      .join("\n");
    expect(dbSource.match(/archive_capture_deadline_at - clock_timestamp\(\)/gu)).toHaveLength(2);
    expect(
      dbSource.match(/new SandboxTransitionWaitBudget\(captureWaitMs, startedAt\)/gu),
    ).toHaveLength(2);
    expect(dbSource.match(/waitBudget.observeCapture\(/gu)).toHaveLength(2);
    expect(dbSource.match(/now >= waitBudget.deadline/gu)).toHaveLength(2);
    expect(dbSource).toContain("captureWaitMs > 0");
  });

  test("exact workspace/group/epoch identity deduplicates only a live attempt", () => {
    const target = {
      workspaceId: "workspace-a",
      sandboxGroupId: "group-b",
      instanceId: "instance-c",
      leaseEpoch: 17,
    };
    expect(sandboxDrainWorkflowId(target)).toBe("sandbox-drain:workspace-a:group-b:17");
    expect(sandboxDrainWorkflowId({ ...target, leaseEpoch: 18 })).not.toBe(
      sandboxDrainWorkflowId(target),
    );
  });

  test("idle checkpoints coalesce into one child per exact lease epoch", () => {
    const target = {
      workspaceId: "workspace-a",
      sandboxGroupId: "group-b",
      instanceId: "instance-c",
      leaseEpoch: 17,
    };
    expect(sandboxIdleCheckpointWorkflowId(target)).toBe(
      "sandbox-idle-checkpoint:workspace-a:group-b:17",
    );
    expect(sandboxIdleCheckpointWorkflowId(target)).not.toBe(sandboxDrainWorkflowId(target));
    expect(sandboxIdleCheckpointWorkflowId({ ...target, leaseEpoch: 18 })).not.toBe(
      sandboxIdleCheckpointWorkflowId(target),
    );
  });

  test("the lifecycle queue is stable and idempotent", () => {
    expect(SANDBOX_REAPER_CHILD_DISPATCH_LIMIT).toBe(500);
    expect(SANDBOX_REAPER_MAINTENANCE_WORKFLOW_ID).toBe("opengeni-sandbox-lease-maintenance-v1");
    expect(SANDBOX_IDLE_CHECKPOINT_SWEEP_WORKFLOW_ID).toBe("opengeni-sandbox-idle-checkpoints-v1");
    expect(sandboxLifecycleTaskQueue("opengeni-runs-ts")).toBe(
      "opengeni-runs-ts-sandbox-lifecycle-v1",
    );
    expect(sandboxLifecycleTaskQueue("opengeni-runs-ts-sandbox-lifecycle-v1")).toBe(
      "opengeni-runs-ts-sandbox-lifecycle-v1",
    );
  });

  test("capture receipts are stable per logical operation and distinct per retry", () => {
    const operationId = "A3ECA6A6-BA96-4A71-AC8F-B9E3C5800EE9";
    expect(sandboxDrainCaptureId(operationId, 1)).toBe(operationId.toLowerCase());
    expect(sandboxDrainCaptureId(operationId, 2)).toBe(
      sandboxDrainCaptureId(operationId.toLowerCase(), 2),
    );
    expect(sandboxDrainCaptureId(operationId, 2)).not.toBe(sandboxDrainCaptureId(operationId, 3));
    expect(sandboxDrainCaptureId(operationId, 2)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(() => sandboxDrainCaptureId("not-a-uuid", 1)).toThrow("operation id is invalid");
    expect(() => sandboxDrainCaptureId(operationId, 0)).toThrow("attempt is invalid");
  });

  test("the legacy activity command routes production runs without touching the database", async () => {
    const settings = testSettings();
    const observability = createObservability(settings, {
      component: "reaper-router-test",
    });
    let starts = 0;
    const services = async (): Promise<ActivityServices> => ({
      settings,
      db: null as never,
      bus: null as never,
      runtime: null as never,
      objectStorage: null,
      documentServices: null as never,
      observability,
      wakeSessionWorkflow: null,
      startSandboxReaperWorkflow: async () => {
        starts += 1;
        return "started";
      },
    });

    const result = await createSandboxLeaseActivities(services).reapSandboxLeases();

    expect(starts).toBe(1);
    expect(result).toEqual({
      examined: 0,
      terminated: 0,
      skipped: 0,
      metered: 0,
      forceDrained: 0,
      modalOrphansTerminated: 0,
    });
  });

  test("wires bounded scan work and independent parallel children", () => {
    const workflowSource = readFileSync(
      fileURLToPath(new URL("../src/workflows/sandbox-reaper.ts", import.meta.url)),
      "utf8",
    );
    const workerSource = readFileSync(
      fileURLToPath(new URL("../src/index.ts", import.meta.url)),
      "utf8",
    );
    // The non-session starts live beside the worker entry, shared with the
    // Postgres orchestrator's job starter.
    const startsSource = readFileSync(
      fileURLToPath(new URL("../src/workflow-starts.ts", import.meta.url)),
      "utf8",
    );
    const maintenanceSource = readFileSync(
      fileURLToPath(new URL("../src/internal-maintenance.ts", import.meta.url)),
      "utf8",
    );
    const activitySource = readFileSync(
      fileURLToPath(new URL("../src/activities/sandbox-lease.ts", import.meta.url)),
      "utf8",
    );

    expect(SANDBOX_REAPER_SCAN_ACTIVITY_TIMEOUT_MS).toBe(5 * 60_000);
    expect(SANDBOX_REAPER_ACTIVITY_HEARTBEAT_INTERVAL_MS).toBe(5_000);
    expect(SANDBOX_REAPER_ACTIVITY_HEARTBEAT_TIMEOUT_MS).toBe(20_000);
    // The proxies use the options both engines share.
    const sweep = WORKFLOW_ACTIVITY_OPTIONS.prepareSandboxLeaseSweep;
    expect(workflowSource).toContain("...WORKFLOW_ACTIVITY_OPTIONS.prepareSandboxLeaseSweep,");
    expect(sweep.startToCloseTimeout).toBe(SANDBOX_REAPER_SCAN_ACTIVITY_TIMEOUT_MS);
    expect(sweep.heartbeatTimeout).toBe(SANDBOX_REAPER_ACTIVITY_HEARTBEAT_TIMEOUT_MS);
    expect(sweep.retry).toMatchObject({ initialInterval: 1_000 });
    expect(sweep.retry).not.toHaveProperty("maximumAttempts");
    expect(workflowSource).toContain("...WORKFLOW_ACTIVITY_OPTIONS.maintainSandboxLeaseSweep,");
    expect(WORKFLOW_ACTIVITY_OPTIONS.maintainSandboxLeaseSweep.retry.maximumAttempts).toBe(1);
    expect(workflowSource).toContain("await drainActivity(input.timeoutClass)");
    expect(workflowSource).toContain("? WORKFLOW_ACTIVITY_OPTIONS.drainSandboxLeaseFast");
    expect(workflowSource).toContain(": WORKFLOW_ACTIVITY_OPTIONS.drainSandboxLeaseExtended");
    for (const drain of [
      WORKFLOW_ACTIVITY_OPTIONS.drainSandboxLeaseFast,
      WORKFLOW_ACTIVITY_OPTIONS.drainSandboxLeaseExtended,
    ]) {
      expect(drain.retry).toMatchObject({ initialInterval: 1_000, maximumInterval: 30_000 });
      expect(drain.retry).not.toHaveProperty("maximumAttempts");
    }
    expect(WORKFLOW_ACTIVITY_OPTIONS.drainSandboxLeaseFast.startToCloseTimeout).toBe(
      SANDBOX_DRAIN_FAST_ACTIVITY_TIMEOUT_MS,
    );
    expect(WORKFLOW_ACTIVITY_OPTIONS.drainSandboxLeaseExtended.startToCloseTimeout).toBe(
      SANDBOX_DRAIN_EXTENDED_ACTIVITY_TIMEOUT_MS,
    );
    expect(workflowSource).toContain("operationId: uuid4()");
    expect(workflowSource).toContain("taskQueue: lifecycleTaskQueue()");
    expect(workflowSource).toContain("export async function sandboxReaperWorkflowV2()");
    expect(workflowSource).toContain("await Promise.all(");
    expect(workflowSource).toContain("await startChild(sandboxDrainWorkflow");
    expect(workflowSource).toContain("await startChild(sandboxReaperMaintenanceWorkflow");
    expect(workflowSource).toContain("parentClosePolicy: ParentClosePolicy.ABANDON");
    expect(workflowSource).toContain("await legacyReaperActivity.reapSandboxLeases()");
    expect(workflowSource).not.toContain("patched(");
    expect(workflowSource).not.toContain("SANDBOX_REAPER_V2_WORKFLOW_ID");

    const workerFactoryStart = workerSource.indexOf("export async function createOpenGeniWorker(");
    const workerFactoryValidation = workerSource.indexOf(
      "assertSandboxReaperActivityTimeout(settings);",
      workerFactoryStart,
    );
    const temporalConnection = workerSource.indexOf(
      'retryStartupDependency(\n        "Temporal"',
      workerFactoryStart,
    );
    expect(workerFactoryValidation).toBeGreaterThan(workerFactoryStart);
    expect(workerFactoryValidation).toBeLessThan(temporalConnection);
    expect(workerSource).toContain("taskQueue: settings.temporalTaskQueue");
    expect(workerSource).toContain("sandboxLifecycleTaskQueue(settings.temporalTaskQueue)");
    expect(startsSource).toContain("sandboxLifecycleTaskQueue(settings.temporalTaskQueue)");
    expect(workerSource).toContain("combineWorkerRunTargets(ownedWorkers)");
    expect(workerSource).toContain(
      "browserDeadlineCheckpointTaskQueue(settings.temporalTaskQueue)",
    );
    expect(startsSource).toContain(
      "browserDeadlineCheckpointTaskQueue(settings.temporalTaskQueue)",
    );
    expect(workerSource).toContain(
      "...createWorkerWorkflowStarts(\n      settings,\n      orchestratorTemporalFallbackStarter(temporal.workflow,",
    );
    expect(startsSource).toContain('workflow.start("sandboxReaperWorkflowV2"');
    expect(startsSource).toContain("workflowId: SANDBOX_REAPER_V2_WORKFLOW_ID");
    // The per-tick reaper Schedule is replaced by a work-checked cadence that
    // starts the same fixed-id router on the lifecycle queue and deletes the
    // legacy Schedule at startup.
    expect(maintenanceSource).toContain('workflowType: "sandboxReaperWorkflowV2"');
    expect(maintenanceSource).toContain("workflowId: SANDBOX_REAPER_V2_WORKFLOW_ID");
    expect(maintenanceSource).toContain('"sandbox-lease-reaper": SANDBOX_REAPER_SCHEDULE_ID');
    expect(maintenanceSource).toContain("assertSandboxReaperActivityTimeout(settings);");
    expect(activitySource).toContain("async function prepareSandboxLeaseSweep()");
    expect(activitySource).toContain("async function drainSandboxLease(");
    expect(activitySource).toContain("captureTimeoutMs: input.captureTimeoutMs");
    expect(activitySource).toContain("const captureTimeoutMs = attempt.captureTimeoutMs");
    expect(activitySource).not.toContain(
      "const captureTimeoutMs = sandboxArchiveCaptureTimeoutMs(settings)",
    );
    expect(activitySource).toContain("startSandboxReaperHeartbeat({");
    expect(activitySource).toContain("context.heartbeat({ ...details");
    expect(activitySource).toContain("await Promise.allSettled(");
    expect(activitySource).not.toContain("for (const row of drainable)");

    const prepareStart = activitySource.indexOf("async function prepareSandboxLeaseSweep()");
    const drainStart = activitySource.indexOf("async function drainSandboxLease(", prepareStart);
    const prepareSource = activitySource.slice(prepareStart, drainStart);
    expect(prepareSource).toContain("await requestDueSandboxRotationsGlobal(");
    expect(prepareSource).toContain("await reapStaleLeaseHoldersGlobal(");
    expect(prepareSource).not.toContain("accrueWarmTick(");
    expect(prepareSource).not.toContain("reconcileTerminalRetainedProcesses(");
    expect(prepareSource).not.toContain("sweepModalOrphans(");
    expect(prepareSource).not.toContain("refreshQueueLeaseAndCreditGauges(");

    const childStart = workflowSource.indexOf("await startChild(sandboxDrainWorkflow");
    const maintenanceStart = workflowSource.indexOf(
      "await startChild(sandboxReaperMaintenanceWorkflow",
    );
    expect(childStart).toBeGreaterThan(-1);
    expect(maintenanceStart).toBeGreaterThan(childStart);
    expect(workflowSource).toContain("parentClosePolicy: ParentClosePolicy.ABANDON");
    expect(workflowSource).toContain("sandbox reaper maintenance child start deferred");
    // Idle checkpoints run in their own sweep workflow type, started from the
    // same tick, so the V2 drain inventory's command history is unchanged.
    const v2Source = workflowSource.slice(
      workflowSource.indexOf("export async function sandboxReaperWorkflowV2()"),
    );
    expect(v2Source).not.toContain("sandboxIdleCheckpoint");
    const sweepSource = workflowSource.slice(
      workflowSource.indexOf("export async function sandboxIdleCheckpointSweepWorkflow()"),
      workflowSource.indexOf("export async function sandboxReaperMaintenanceWorkflow("),
    );
    expect(sweepSource).toContain("listIdleSandboxCheckpoints()");
    expect(sweepSource).toContain("await startChild(sandboxIdleCheckpointWorkflow");
    expect(sweepSource).toContain("workflowId: sandboxIdleCheckpointWorkflowId(target)");
    expect(sweepSource).toContain("parentClosePolicy: ParentClosePolicy.ABANDON");
    expect(sweepSource).toContain("if (alreadyRunningChild(error)) return;");
    expect(startsSource).toContain('workflow.start("sandboxIdleCheckpointSweepWorkflow"');
    expect(startsSource).toContain("workflowId: SANDBOX_IDLE_CHECKPOINT_SWEEP_WORKFLOW_ID");
  });
});
