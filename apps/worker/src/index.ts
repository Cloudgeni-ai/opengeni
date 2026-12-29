import {
  dbSearchPath,
  environmentsEncryptionKeyBytes,
  assertConnectionSettings,
  getSettings,
  resolveNatsComponentAuth,
  retryStartupDependency,
  startupRetryOptions,
  temporalConnectionOptions,
  type Settings,
} from "@opengeni/config";
import { startBedrockModelDiscovery } from "@opengeni/runtime/bedrock";
import { configureSecretRedactionKey } from "@opengeni/vaults";
import {
  assertRuntimeDatabaseReadiness,
  isRetryableRuntimeDatabaseStartupError,
  createDb,
  createReadinessPool,
  databasePasswordFileOptions,
  databasePoolOptions,
  observeDatabaseCredentialEvents,
  reportRuntimeDatabaseDegraded,
  getContextCompactionPendingSummary,
  markSessionWorkflowWakeDelivered,
  summarizeSessionRecoveryBacklog,
  type Database,
  type ReadinessPool,
  type RuntimeDatabaseDegradedListener,
  type RuntimeDatabasePostureOptions,
  settleSubscriptionRefreshes,
} from "@opengeni/db";
import {
  createNatsEventBus,
  requireSessionEventDurableFanoutCapability,
  type EventBus,
} from "@opengeni/events";
import {
  createObservability,
  installCpuSamplingSignal,
  installEventLoopBlockLog,
  logStartupDependencyRetry,
  logStartupDependencyWaiting,
  type StartupDependencyWaitingEvent,
  type Observability,
} from "@opengeni/observability";
import {
  Connection,
  isGrpcServiceError,
  ScheduleAlreadyRunning,
  ScheduleNotFoundError,
  ScheduleOverlapPolicy,
  Client as TemporalClient,
  type WorkflowClient,
} from "@temporalio/client";
import {
  NativeConnection,
  Worker,
  type WorkerInterceptors,
  type WorkflowBundleOption,
} from "@temporalio/worker";
import { existsSync } from "node:fs";
import { prepareObjectStorageProvider } from "@opengeni/storage";
import { fileURLToPath } from "node:url";
import type { createControlActivities } from "./activities-control";
import type { createTurnActivities } from "./activities-turn";
import type { ActivityDependencies } from "./activities/types";
import { closeNativeExternalVaultProviders } from "./external-vault-providers";
import {
  countUnansweredQueries,
  observeDatabasePool,
  workerDatabaseWarmConnections,
} from "./database-pool";
import type {
  InspectSessionAttemptActivity,
  SignalCodexCapacityWorkflow,
  SignalSessionAttemptQuiesced,
  StartSandboxReaperWorkflow,
  StartVideoGenerationWorkflow,
  StartRecordingWorkflow,
  StartDocumentIndexRound,
  StartRigProviderImageRefresh,
  StartSessionTitleWorkflow,
  StartBackgroundCommandCredentialRenewal,
  WakeSessionWorkflowSignal,
} from "./activities/types";
import { turnTaskQueue } from "./workflows/activities";
import { createWorkerWorkflowStarts, workspaceRoutedWorkerStarts } from "./workflow-starts";
import { openPostgresWorkerJobsInPlace } from "./orchestrator/jobs/in-place";
import { createTurnTaskQueueStatsClient } from "./turn-task-queue-reader";
import { installTemporalRuntimeLogging } from "./temporal-runtime-logger";
// ---- Postgres orchestrator (docs/postgres-orchestrator.md) ----
import {
  createOrchestratorWorkerRuntime,
  createPostgresOnlyWorkerBundle,
  orchestratorReadinessChecks,
  withOrchestratorRunTarget,
  type OrchestratorWorkerHook,
} from "./orchestrator/runtime";
// ---- end Postgres orchestrator ----
import {
  closeWorkerHttpAfterActivityExecution,
  withTurnWorkerActivityTelemetry,
  type TurnWorkerActivityTelemetry,
} from "./turn-worker-activity-telemetry";
import {
  dbReadyCheck,
  natsReadyCheck,
  startWorkerHttpServer,
  temporalReadyCheck,
  WORKER_READINESS_PROBE_TIMEOUT_MS,
  type WorkerLifecycleState,
} from "./http";
import { controlSignedEventBusOptions } from "./control-signing";
import {
  initializeContextCompactionMetrics,
  startContextCompactionPendingMonitor,
} from "./observability-metrics/compaction";
import { initializeKnowledgeIndexMetrics } from "./observability-metrics/knowledge-index";
import { initializeWorkerOutcomeMetrics } from "./observability-metrics/worker-outcomes";
import { observabilityEventBusOptions } from "./observability-metrics/runtime-hooks";
import { startSessionRecoveryMonitor } from "./observability-metrics/session-recovery";
import {
  startTurnCapacityMonitor,
  type TurnTaskQueueStats,
  type TurnTaskQueueReadOptions,
  type TurnTaskQueueIdentity,
} from "./observability-metrics/turn-queue";
import {
  configureBillingLegacyAccounts,
  resolveCatalogSettings,
  TURN_ACTIVITY_CANCELLATION_HEARTBEAT_INTERVAL_MS,
} from "@opengeni/core";
import { startInternalMaintenanceCadences } from "./internal-maintenance";
import {
  CONTROL_WORKER_MAX_CACHED_WORKFLOWS,
  CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES,
  CONTROL_WORKER_MAX_CONCURRENT_WORKFLOW_TASKS,
  createTurnWorkerConcurrencyPlan,
  turnWorkerConcurrencyLogFields,
} from "./concurrency";
import {
  combineWorkerRunTargets,
  constructWithOwnedConnection,
  createWorkerServiceLifecycle,
  createWorkerCleanupContainment,
  type WorkerServiceLifecycle,
  type WorkerRunTarget,
} from "./worker-service-lifecycle";
import {
  armWorkerProcessExitDeadline,
  closeWithinBudget,
  SUBSCRIPTION_REFRESH_SETTLE_MS,
  resolveWorkerShutdownTiming,
  runWorkerProcessEntrypoint,
  temporalWorkerShutdownOptions,
  type WorkerShutdownTiming,
} from "./worker-shutdown";
import {
  createTurnWorkerMemoryPressureGuard,
  turnWorkerMemoryPressureGuardEnabled,
  type TurnWorkerMemoryPressureGuard,
} from "./memory-pressure-guard";
import { assertSandboxReaperActivityTimeout } from "./sandbox-reaper-timeout";
import { createActivityMemoryTelemetry } from "./activity-memory-telemetry";
import {
  type SpeakerModelsProvisioner,
  startSpeakerModelsProvisioner,
} from "./speaker-models/provision";
import {
  startEditableArtifactPdfConverter,
  type EditableArtifactPdfConverterHandle,
} from "./editable-artifact-pdf-converter-service";
import { createRigVerificationRunInspector } from "./rig-verification-runs";
import { installWorkerUnhandledRejectionBoundary } from "./unhandled-rejection-boundary";
import {
  orchestratorRetainedRuns,
  orchestratorTemporalFallbackStarter,
  type OrchestratorRoutedStarter,
} from "@opengeni/orchestrator";
import { sandboxLifecycleTaskQueue } from "./sandbox-reaper-contract";
import { browserDeadlineCheckpointTaskQueue } from "./browser-deadline-checkpoint-contract";
import { backgroundCommandCredentialsTaskQueue } from "./background-command-credentials-contract";

export {
  createHostExportPump,
  type HostExportDrainResult,
  type HostExportPump,
  type HostExportPumpOptions,
  type HostEventExport,
  type HostEventExportBatch,
  type HostEventSink,
  type HostLifecycleFactExport,
  type HostLifecycleFactExportBatch,
  type HostLifecycleFactSink,
  type HostUsageExport,
  type HostUsageExportBatch,
  type HostUsageSink,
} from "./host-export";
export {
  INTERNAL_MAINTENANCE_JOBS,
  KNOWLEDGE_INDEXING_PERIOD_MS,
  KNOWLEDGE_INDEXING_SCHEDULE_ID,
  SITE_AUTH_MAINTENANCE_PERIOD_MS,
  SITE_AUTH_MAINTENANCE_SCHEDULE_ID,
  startInternalMaintenanceCadences,
  type InternalMaintenanceJob,
} from "./internal-maintenance";
export {
  CONTROL_WORKER_SHUTDOWN_FORCE_MS,
  CONTROL_WORKER_SHUTDOWN_GRACE_MS,
  WORKER_PROCESS_EXIT_MARGIN_MS,
  WORKER_SHUTDOWN_MIN_CHECKPOINT_WINDOW_MS,
  resolveWorkerShutdownTiming,
  type WorkerShutdownTiming,
} from "./worker-shutdown";

// ---- Postgres orchestrator: for hosts that compose createOpenGeniWorker themselves ----
export {
  createOrchestratorWorkerRuntime,
  type OrchestratorWorkerHook,
  type OrchestratorWorkerRuntime,
} from "./orchestrator/runtime";
// ---- end Postgres orchestrator ----

export const FILE_UPLOAD_REAPER_SCHEDULE_ID = "opengeni-file-upload-reaper";
export const FILE_UPLOAD_REAPER_PERIOD_MS = 15 * 60 * 1_000;
export const SESSION_STORAGE_MAINTENANCE_SCHEDULE_ID = "opengeni-session-storage-maintenance";
export const SESSION_STORAGE_MAINTENANCE_PERIOD_MS = 5 * 60 * 1_000;
export type OpenGeniWorkerRole = "control" | "turn";

export type WorkerOptions = {
  role: OpenGeniWorkerRole;
  settings?: Settings;
  activities?: ReturnType<typeof createControlActivities> | ReturnType<typeof createTurnActivities>;
  activityDependencies?: ActivityDependencies;
  /** Override the release-coherent workflow artifact. Most hosts should omit this. */
  workflowBundle?: WorkflowBundleOption;
  /** The Postgres orchestrator engine (createOpenGeniWorkerService supplies it). */
  orchestrator?: OrchestratorWorkerHook;
};

type TemporalActivityLease = {
  lastHeartbeatTime?: { seconds?: unknown; nanos?: number | null } | null;
  lastStartedTime?: { seconds?: unknown; nanos?: number | null } | null;
  activityOptions?: {
    heartbeatTimeout?: { seconds?: unknown; nanos?: number | null } | null;
  } | null;
};

function temporalTimeMs(
  value: { seconds?: unknown; nanos?: number | null } | null | undefined,
): number | null {
  if (value?.seconds === undefined || value.seconds === null) return null;
  return Number(String(value.seconds)) * 1_000 + Math.floor((value.nanos ?? 0) / 1_000_000);
}

export function temporalActivityLeaseSettled(
  pending: TemporalActivityLease | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!pending) return true;
  const heartbeatAt =
    temporalTimeMs(pending.lastHeartbeatTime) ?? temporalTimeMs(pending.lastStartedTime);
  const heartbeatTimeoutMs = temporalTimeMs(pending.activityOptions?.heartbeatTimeout);
  return (
    heartbeatAt !== null && heartbeatTimeoutMs !== null && nowMs >= heartbeatAt + heartbeatTimeoutMs
  );
}

/** The exact Temporal workflow run is absent, so it cannot retain an activity. */
export function temporalWorkflowExecutionNotFound(error: unknown): boolean {
  // gRPC status code 5 is NOT_FOUND. The typed guard prevents unrelated
  // provider/HTTP errors carrying a numeric code from proving quiescence.
  return isGrpcServiceError(error) && error.code === 5;
}

/** Load exactly one role's activity graph. Exported for embedded hosts and the
 * process-RSS conformance benchmark; construction remains side-effect free
 * until an activity first resolves its injected services. */
export async function createDefaultWorkerActivities(
  role: OpenGeniWorkerRole,
  dependencies: ActivityDependencies = {},
) {
  if (dependencies.objectStorage == null) {
    prepareObjectStorageProvider(dependencies.settings ?? getSettings());
  }
  // Accounts on the billing terms from before the app/API split (CloudGeni).
  configureBillingLegacyAccounts((dependencies.settings ?? getSettings()).billingLegacyAccountIds);
  // Saved secret values in tool output are fingerprinted with this key, the
  // same in every API and worker process (docs/secrets.md).
  configureSecretRedactionKey(
    environmentsEncryptionKeyBytes(dependencies.settings ?? getSettings()),
  );
  return role === "control"
    ? (await import("./activities-control")).createControlActivities(dependencies)
    : (await import("./activities-turn")).createTurnActivities(dependencies);
}

type WorkerWorkflowDefinition =
  | { workflowBundle: WorkflowBundleOption }
  | { workflowsPath: string };

/**
 * Resolve the deterministic workflow graph without asking installed hosts to
 * transpile or relocate package TypeScript. Monorepo source execution retains
 * the source path for the local development loop; published dist execution
 * fails closed unless the build-generated sibling artifact is present.
 */
export function resolveOpenGeniWorkflowDefinition(
  moduleUrl: string = import.meta.url,
): WorkerWorkflowDefinition {
  const modulePath = fileURLToPath(moduleUrl).replaceAll("\\", "/");
  if (modulePath.endsWith("/src/index.ts")) {
    return { workflowsPath: fileURLToPath(new URL("./workflows.ts", moduleUrl)) };
  }
  const codePath = fileURLToPath(new URL("./workflow-bundle.js", moduleUrl));
  if (!existsSync(codePath)) {
    throw new Error(
      `Opengeni workflow bundle is missing at ${codePath}; rebuild or reinstall @opengeni/worker-bundle`,
    );
  }
  return { workflowBundle: { codePath } };
}

export function turnCancellationHeartbeatThrottleOptions() {
  return {
    maxHeartbeatThrottleInterval: TURN_ACTIVITY_CANCELLATION_HEARTBEAT_INTERVAL_MS,
    defaultHeartbeatThrottleInterval: TURN_ACTIVITY_CANCELLATION_HEARTBEAT_INTERVAL_MS,
  } as const;
}

export async function createOpenGeniWorker(options: WorkerOptions): Promise<{
  worker: WorkerRunTarget;
  connection: NativeConnection;
  activityTelemetry?: TurnWorkerActivityTelemetry;
  turnQueueIdentity?: TurnTaskQueueIdentity;
  shutdownTiming: WorkerShutdownTiming;
}> {
  const settings = options.settings ?? getSettings();
  if (options.role === "control") {
    // The exported lower-level factory is itself poll-capable. Validate here so
    // embedded hosts cannot bypass the reaper budget contract by omitting the
    // higher-level service and its Schedule-registration lifecycle.
    assertSandboxReaperActivityTimeout(settings);
  }
  const observability =
    options.activityDependencies?.observability ??
    createObservability(settings, { component: `worker-${options.role}` });
  // Amazon Bedrock: the same model list the API offers (docs/amazon-bedrock.md).
  await startBedrockModelDiscovery(settings, {
    onError: (error) =>
      observability.warn("Amazon Bedrock model discovery failed", {
        error: error instanceof Error ? error.message : String(error),
      }),
  });
  const shutdownTiming = resolveWorkerShutdownTiming(options.role, settings);
  if (shutdownTiming.configuredGraceMs !== undefined) {
    observability.warn("turn worker shutdown grace shortened to keep the checkpoint window", {
      surface: "worker_shutdown",
      reason: "grace_exceeds_force_window",
      delayMs: shutdownTiming.graceMs,
    });
  }
  initializeWorkerOutcomeMetrics(observability);
  if (options.role === "turn") {
    initializeContextCompactionMetrics(observability);
  }
  if (options.role === "control") {
    initializeKnowledgeIndexMetrics(observability);
  }
  if (options.role === "turn" && options.workflowBundle) {
    throw new Error("workflowBundle is valid only for the control worker role");
  }
  const { ensureModalRegistryImage, prepareModalSdk } = await import("@opengeni/runtime/sandbox");
  prepareModalSdk(settings);
  // Pre-resolve a PRIVATE-registry sandbox image before any turn creates a box.
  // A provider-native OPENGENI_MODAL_IMAGE_ID intentionally bypasses this
  // registry path and is resolved by ModalImageSelector.fromId at create time.
  // Otherwise this is a no-op unless the registry secret + logical ref are both
  // set. Memoized in the provider, so it runs once per process.
  if (options.role === "turn") {
    await retryStartupDependency(
      "Modal private-registry image",
      () => ensureModalRegistryImage(settings),
      {
        ...startupRetryOptions(settings),
        onRetry: (event) => logStartupDependencyRetry(observability, event),
        onWaiting: (event) => logStartupDependencyWaiting(observability, event),
      },
    );
  }
  // ---- Postgres orchestrator: no Temporal engine, no Temporal connection ----
  if (options.orchestrator && !options.orchestrator.engines.temporal) {
    return await createPostgresOnlyWorkerBundle(options.orchestrator, {
      role: options.role,
      settings,
      observability,
      shutdownTiming,
      ...(options.activities ? { activities: options.activities } : {}),
      activityDependencies: { ...options.activityDependencies },
      createActivities: (dependencies) => createDefaultWorkerActivities(options.role, dependencies),
    });
  }
  // ---- end Postgres orchestrator ----
  return constructWithOwnedConnection(
    () =>
      retryStartupDependency(
        "Temporal",
        () => NativeConnection.connect(temporalConnectionOptions(settings)),
        {
          ...startupRetryOptions(settings),
          onRetry: (event) => logStartupDependencyRetry(observability, event),
          onWaiting: (event) => logStartupDependencyWaiting(observability, event),
        },
      ),
    async (connection) => {
      // Postgres orchestrator: a process running both engines records that
      // the Temporal engine runs only once its Temporal worker is connected.
      options.orchestrator?.temporalWorkerConnected?.();
      let turnWorker: Worker | undefined;
      let cleanupDrainRequested = false;
      const activityDependencies = {
        ...options.activityDependencies,
        settings,
        observability,
        requestWorkerDrain:
          options.activityDependencies?.requestWorkerDrain ??
          (() => {
            if (cleanupDrainRequested) return;
            if (!turnWorker) throw new Error("turn worker lifecycle is not initialized");
            turnWorker.shutdown();
            cleanupDrainRequested = true;
          }),
      };
      const unfencedActivities =
        options.activities ??
        (await createDefaultWorkerActivities(options.role, activityDependencies));
      // Postgres orchestrator: both engines run, so Temporal peeks are fenced.
      const activities = options.orchestrator
        ? options.orchestrator.fenceTemporalActivities(unfencedActivities)
        : unfencedActivities;
      const turnConcurrency =
        options.role === "turn"
          ? createTurnWorkerConcurrencyPlan(settings, { observability })
          : null;
      // Names the activity behind a memory spike: each activity's peak process
      // memory growth, logged by name past a threshold. One sampler for every
      // worker in this process.
      const interceptors: WorkerInterceptors = {
        activity: [createActivityMemoryTelemetry({ observability }).interceptor],
      };
      const workflowDefinition =
        options.role === "control"
          ? options.workflowBundle
            ? { workflowBundle: options.workflowBundle }
            : resolveOpenGeniWorkflowDefinition()
          : {};
      const sharedWorkerOptions = {
        connection,
        namespace: settings.temporalNamespace,
        activities,
        interceptors,
        // Cancellation is delivered through an activity heartbeat. Keep the SDK
        // throttle aligned with runAgentTurn's local heartbeat cadence so the
        // four-second control contract still has time for physical writer drain
        // and exact receipt-gated replacement admission.
        ...turnCancellationHeartbeatThrottleOptions(),
        // GRACEFUL DEPLOY SHUTDOWN (with the SIGTERM handler in startWorker):
        // shutdown() stops polling at once, so new and recovered work goes to
        // other workers. In-flight activities get the role's grace to finish
        // naturally (turns: OPENGENI_TURN_WORKER_SHUTDOWN_GRACE_MS, default
        // 90s); the rest are then CANCELLED with WORKER_SHUTDOWN, which
        // checkpoints a turn as recoverable. The force time is the SDK's hard
        // ceiling and must fit inside the pod's termination grace period.
        ...temporalWorkerShutdownOptions(shutdownTiming),
      } as const;
      const worker = await Worker.create({
        ...sharedWorkerOptions,
        taskQueue:
          options.role === "control"
            ? settings.temporalTaskQueue
            : turnTaskQueue(settings.temporalTaskQueue),
        ...(options.role === "control"
          ? {
              ...workflowDefinition,
              reuseV8Context: true,
              workflowThreadPoolSize: 1,
              maxCachedWorkflows: CONTROL_WORKER_MAX_CACHED_WORKFLOWS,
              maxConcurrentWorkflowTaskExecutions: CONTROL_WORKER_MAX_CONCURRENT_WORKFLOW_TASKS,
              maxConcurrentActivityTaskExecutions: CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES,
            }
          : turnConcurrency!.options),
      });
      if (options.role !== "control") {
        turnWorker = worker;
        turnConcurrency?.admission?.finalizeStartupBaseline();
        const turnQueueIdentity = {
          temporalNamespace: worker.options.namespace,
          taskQueue: worker.options.taskQueue,
        };
        return {
          ...withOrchestratorRunTarget(
            options.orchestrator,
            withTurnWorkerActivityTelemetry(worker, {
              observability,
              identity: turnQueueIdentity,
              // No invented identity when running outside Kubernetes. Scaler
              // consumers must reject empty/missing UID coverage.
              podUid: process.env.OPENGENI_POD_UID ?? "",
            }),
            { activities, admission: turnConcurrency?.admission ?? null },
          ),
          connection,
          turnQueueIdentity,
          shutdownTiming,
        };
      }

      const ownedWorkers = [worker];
      try {
        // The new activity type has its own queue. Retain the V1 poller so old
        // drain histories finish; old binaries never receive checkpoint work.
        for (const taskQueue of [
          sandboxLifecycleTaskQueue(settings.temporalTaskQueue),
          browserDeadlineCheckpointTaskQueue(settings.temporalTaskQueue),
          backgroundCommandCredentialsTaskQueue(settings.temporalTaskQueue),
        ]) {
          const lifecycleWorker = await Worker.create({
            ...sharedWorkerOptions,
            ...workflowDefinition,
            taskQueue,
            reuseV8Context: true,
            workflowThreadPoolSize: 1,
            maxCachedWorkflows: CONTROL_WORKER_MAX_CACHED_WORKFLOWS,
            maxConcurrentWorkflowTaskExecutions: CONTROL_WORKER_MAX_CONCURRENT_WORKFLOW_TASKS,
            maxConcurrentActivityTaskExecutions: CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES,
          });
          ownedWorkers.push(lifecycleWorker);
        }
        return withOrchestratorRunTarget(
          options.orchestrator,
          { worker: combineWorkerRunTargets(ownedWorkers), connection, shutdownTiming },
          { activities },
        );
      } catch (error) {
        for (const ownedWorker of ownedWorkers) {
          try {
            ownedWorker.shutdown();
          } catch {
            // Preserve the lifecycle worker construction failure. The base poller
            // still received its shutdown request; a secondary synchronous
            // shutdown error must not replace the startup root cause.
          }
        }
        throw error;
      }
    },
    (connection) => connection.close(),
  );
}

// A signalWithStart capability so a worker activity can wake a PARENT
// session's workflow when a spawned worker completes (the parent may have
// idled and let its run finish, so a plain signal would not start one).
// Separate from the worker's NativeConnection: the @temporalio/client
// Connection is what exposes workflow.signalWithStart.
export async function createWorkerWorkflowSignaler(
  settings: Settings,
  db: Database,
): Promise<{
  wakeSessionWorkflow: WakeSessionWorkflowSignal;
  signalSessionAttemptQuiesced: SignalSessionAttemptQuiesced;
  inspectSessionAttemptActivity: InspectSessionAttemptActivity;
  signalCodexCapacityWorkflow: SignalCodexCapacityWorkflow;
  getTurnTaskQueueStats: (
    options?: TurnTaskQueueReadOptions,
    identity?: TurnTaskQueueIdentity,
  ) => Promise<TurnTaskQueueStats>;
  startSandboxReaperWorkflow: StartSandboxReaperWorkflow;
  startVideoGenerationWorkflow: StartVideoGenerationWorkflow;
  startSessionTitleWorkflow: StartSessionTitleWorkflow;
  startRecordingWorkflow: StartRecordingWorkflow;
  startRigProviderImageRefresh: StartRigProviderImageRefresh;
  startDocumentIndexRound: StartDocumentIndexRound;
  /** The client's `workflow`, for starts routed by workspace (orchestrator/jobs/worker-jobs.ts). */
  temporalWorkflow?: WorkflowClient;
  startBackgroundCommandCredentialRenewal?: StartBackgroundCommandCredentialRenewal;
  check: () => Promise<void>;
  close: () => Promise<void>;
}> {
  const connectionOptions = temporalConnectionOptions(settings);
  const connection = await Connection.connect(connectionOptions);
  const statsClient = createTurnTaskQueueStatsClient(connectionOptions);
  const temporal = new TemporalClient({ connection, namespace: settings.temporalNamespace });
  return {
    wakeSessionWorkflow: async ({
      accountId,
      workspaceId,
      sessionId,
      workflowId,
      wakeRevision,
      interruptionRequested,
      onSignalAccepted,
    }) => {
      if (interruptionRequested) {
        await temporal.workflow.signalWithStart("sessionWorkflow", {
          taskQueue: settings.temporalTaskQueue,
          workflowId,
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [{ accountId, workspaceId, sessionId }],
          signal: "sessionControl",
          signalArgs: [],
        });
      } else {
        await temporal.workflow.signalWithStart("sessionWorkflow", {
          taskQueue: settings.temporalTaskQueue,
          workflowId,
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [{ accountId, workspaceId, sessionId }],
          signal: "queueChanged",
        });
      }
      onSignalAccepted?.();
      return await markSessionWorkflowWakeDelivered(db, {
        accountId,
        workspaceId,
        sessionId,
        temporalWorkflowId: workflowId,
        wakeRevision,
      });
    },
    signalSessionAttemptQuiesced: async (proof) => {
      await temporal.workflow.signalWithStart("sessionWorkflow", {
        taskQueue: settings.temporalTaskQueue,
        workflowId: proof.workflowId,
        workflowIdReusePolicy: "ALLOW_DUPLICATE",
        args: [
          {
            accountId: proof.accountId,
            workspaceId: proof.workspaceId,
            sessionId: proof.sessionId,
          },
        ],
        signal: "sessionAttemptQuiesced",
        signalArgs: [proof],
      });
      // No wake-outbox row exists yet: the direct receipt transaction failed.
      // The signalled workflow's DB-only control activity owns committing the
      // receipt and its exact wake revision atomically.
    },
    inspectSessionAttemptActivity: async ({ workflowId, workflowRunId, activityId }) => {
      let description;
      try {
        description = await connection.workflowService.describeWorkflowExecution({
          namespace: settings.temporalNamespace,
          execution: { workflowId, runId: workflowRunId },
        });
      } catch (error) {
        if (temporalWorkflowExecutionNotFound(error)) return "settled";
        throw error;
      }
      const pending = description.pendingActivities?.find(
        (activity) => activity.activityId === activityId,
      );
      return temporalActivityLeaseSettled(pending) ? "settled" : "pending";
    },
    signalCodexCapacityWorkflow: async ({
      accountId,
      workspaceId,
      sessionId,
      workflowId,
      wakeRevision,
    }) => {
      await temporal.workflow.signalWithStart("sessionWorkflow", {
        taskQueue: settings.temporalTaskQueue,
        workflowId,
        workflowIdReusePolicy: "ALLOW_DUPLICATE",
        args: [{ accountId, workspaceId, sessionId }],
        signal: "codexCapacityChanged",
        signalArgs: [wakeRevision],
      });
      // A typed capacity signal cannot acknowledge the generic outbox row:
      // another producer may have advanced it with a Pause/Steer that requires
      // sessionControl. The global dispatcher owns that acknowledgement.
    },
    getTurnTaskQueueStats: (
      readOptions = { signal: new AbortController().signal, deadline: Date.now() + 5_000 },
      identity = {
        temporalNamespace: settings.temporalNamespace,
        taskQueue: turnTaskQueue(settings.temporalTaskQueue),
      },
    ) => statsClient.read(readOptions, identity),
    // Non-session starts, shared with the Postgres orchestrator's job starter;
    // each counted while in flight, so a workspace move is acknowledged only
    // after the starts that began before it (OrchestratorStartsInFlight).
    // A REJECT_DUPLICATE id (the once-a-day rig image refresh) first looks
    // for a run the Postgres engine retains: a workspace moved back from
    // Postgres is not listed once its move settles.
    ...createWorkerWorkflowStarts(
      settings,
      orchestratorTemporalFallbackStarter(temporal.workflow, { db, dbSchema: settings.dbSchema }),
    ),
    temporalWorkflow: temporal.workflow,
    check: async () => {
      await connection.workflowService.getSystemInfo({});
    },
    close: async () => {
      await Promise.all([statsClient.close(), connection.close()]);
    },
  };
}

/**
 * Register the one provider-neutral expired direct-upload cleanup Schedule.
 * Unlike sandbox GC this is always registered: file uploads can be enabled in
 * deployments where sandbox ownership is disabled. The activity is a cheap
 * no-op when object storage is not configured.
 */
export async function registerFileUploadReaperSchedule(
  settings: Settings,
  observability: Observability,
): Promise<{ registered: boolean; close: () => Promise<void> }> {
  const connection = await Connection.connect(temporalConnectionOptions(settings));
  const temporal = new TemporalClient({ connection, namespace: settings.temporalNamespace });
  try {
    await temporal.schedule.create({
      scheduleId: FILE_UPLOAD_REAPER_SCHEDULE_ID,
      spec: { intervals: [{ every: FILE_UPLOAD_REAPER_PERIOD_MS }] },
      action: {
        type: "startWorkflow",
        workflowType: "fileUploadReaperWorkflow",
        taskQueue: settings.temporalTaskQueue,
        args: [],
      },
      policies: {
        overlap: ScheduleOverlapPolicy.SKIP,
        catchupWindow: "1m",
        pauseOnFailure: false,
      },
    });
    observability.info("Registered the global file-upload reaper Schedule", {
      scheduleId: FILE_UPLOAD_REAPER_SCHEDULE_ID,
      reaperPeriodMs: FILE_UPLOAD_REAPER_PERIOD_MS,
    });
    return { registered: true, close: async () => connection.close() };
  } catch (error) {
    if (error instanceof ScheduleAlreadyRunning) {
      observability.info("Global file-upload reaper Schedule already registered", {
        scheduleId: FILE_UPLOAD_REAPER_SCHEDULE_ID,
      });
      return { registered: false, close: async () => connection.close() };
    }
    await connection.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Register the deployment-wide session storage maintenance Schedule. Always
 * registered: legacy content compaction is lossless. Overlap is skipped so one
 * pass never races another.
 */
export async function registerSessionStorageMaintenanceSchedule(
  settings: Settings,
  observability: Observability,
): Promise<{ registered: boolean; close: () => Promise<void> }> {
  const connection = await Connection.connect(temporalConnectionOptions(settings));
  const temporal = new TemporalClient({ connection, namespace: settings.temporalNamespace });
  try {
    await temporal.schedule.create({
      scheduleId: SESSION_STORAGE_MAINTENANCE_SCHEDULE_ID,
      spec: { intervals: [{ every: SESSION_STORAGE_MAINTENANCE_PERIOD_MS }] },
      action: {
        type: "startWorkflow",
        workflowType: "sessionStorageMaintenanceWorkflow",
        taskQueue: settings.temporalTaskQueue,
        args: [],
      },
      policies: {
        overlap: ScheduleOverlapPolicy.SKIP,
        catchupWindow: "1m",
        pauseOnFailure: false,
      },
    });
    observability.info("Registered the session storage maintenance Schedule", {
      scheduleId: SESSION_STORAGE_MAINTENANCE_SCHEDULE_ID,
      periodMs: SESSION_STORAGE_MAINTENANCE_PERIOD_MS,
    });
    return { registered: true, close: async () => connection.close() };
  } catch (error) {
    if (error instanceof ScheduleAlreadyRunning) {
      observability.info("Session storage maintenance Schedule already registered", {
        scheduleId: SESSION_STORAGE_MAINTENANCE_SCHEDULE_ID,
      });
      return { registered: false, close: async () => connection.close() };
    }
    await connection.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Remove the internal Temporal Schedules once the Postgres orchestrator is
 * the primary and runs them as crons. Absent is success; running scheduled
 * workflows finish on the draining Temporal engine.
 */
export async function deleteInternalTemporalSchedules(
  settings: Settings,
  observability: Observability,
): Promise<void> {
  const connection = await Connection.connect(temporalConnectionOptions(settings));
  try {
    const temporal = new TemporalClient({ connection, namespace: settings.temporalNamespace });
    for (const scheduleId of [
      FILE_UPLOAD_REAPER_SCHEDULE_ID,
      SESSION_STORAGE_MAINTENANCE_SCHEDULE_ID,
    ]) {
      try {
        await temporal.schedule.getHandle(scheduleId).delete();
        observability.info("Deleted a Temporal Schedule the Postgres orchestrator now runs", {
          scheduleId,
        });
      } catch (error) {
        if (!(error instanceof ScheduleNotFoundError)) throw error;
      }
    }
  } finally {
    await connection.close().catch(() => undefined);
  }
}

export type OpenGeniWorkerServiceOptions = Omit<WorkerOptions, "activityDependencies"> & {
  /** Host-owned deadline hook, shared by signal and internal drain requests. */
  onDrainStarted?: () => void;
  activityDependencies: ActivityDependencies & { db: Database; bus: EventBus };
  /** Host-owned final containment after a stalled cleanup has drained peers.
   * The standalone process exits; embedded hosts own their termination policy.
   * Supplying it also lets `run()` resolve once only contained finalizers
   * remain in flight, so the host must exit its process after `run()` settles. */
  terminateWorker?: () => void;
  /**
   * Exact catalog posture required by the standalone runtime. Embedded hosts
   * may omit this when they own an equivalent database isolation contract.
   */
  databasePosture?: RuntimeDatabasePostureOptions;
  /**
   * Receives the degraded findings (missing required EXECUTE grants) of each
   * `databasePosture` readiness inspection. Defaults to a reporter that logs
   * them and sets `opengeni_runtime_database_degraded_findings`.
   */
  onDegradedDatabasePosture?: RuntimeDatabaseDegradedListener;
  /**
   * `role-default` registers Opengeni's internal maintenance schedules on a
   * control worker only. These are engine maintenance schedules, not a host's
   * product-level scheduled-agent jobs. Use `none` when another control worker
   * in the same deployment owns them.
   */
  internalSchedules?: "role-default" | "none";
  /**
   * Set false only when the host exposes equivalent lifecycle endpoints itself.
   * A dedicated readiness database prevents ordinary activity-pool saturation
   * from making an otherwise healthy Temporal worker fail Kubernetes readiness.
   * The embedding host retains ownership of this handle.
   */
  http?:
    | false
    | {
        readinessTimeoutMs?: number;
        readinessDb?: Database;
        /**
         * Takes the place of `readinessDb` with a connection that is replaced
         * when it stops answering (`createReadinessPool`). The host closes it.
         */
        readinessPool?: ReadinessPool;
      };
};

export type OpenGeniWorkerService = {
  readonly role: OpenGeniWorkerRole;
  readonly worker: WorkerRunTarget;
  readonly connection: NativeConnection;
  /** The role's natural-drain grace, SDK force time and process exit deadline. */
  readonly shutdownTiming: WorkerShutdownTiming;
  state(): WorkerLifecycleState;
  run(): Promise<void>;
  drain(reason?: string): void;
  close(): Promise<void>;
};

export function workerOwnsInternalSchedules(
  role: OpenGeniWorkerRole,
  policy: OpenGeniWorkerServiceOptions["internalSchedules"] = "role-default",
): boolean {
  return role === "control" && policy !== "none";
}

/**
 * Construct one role-specific worker process around the lower-level Temporal
 * worker factory. The service owns every Temporal client and HTTP listener it
 * creates. The embedding host retains ownership of its injected DB and EventBus
 * handles and closes those only after this service has drained.
 */
export async function createOpenGeniWorkerService(
  options: OpenGeniWorkerServiceOptions,
): Promise<OpenGeniWorkerService> {
  requireSessionEventDurableFanoutCapability(options.activityDependencies.bus);
  const settings = options.settings ?? getSettings();
  const observability =
    options.activityDependencies.observability ??
    createObservability(settings, { component: `worker-${options.role}` });
  const retryOptions = {
    ...startupRetryOptions(settings),
    onWaiting: (event: StartupDependencyWaitingEvent) =>
      logStartupDependencyWaiting(observability, event),
  };
  const onRetry = (event: Parameters<typeof logStartupDependencyRetry>[1]) =>
    logStartupDependencyRetry(observability, event);
  let lifecycle: WorkerServiceLifecycle | undefined;
  let cleanupContainment: ReturnType<typeof createWorkerCleanupContainment> | undefined;
  let signaler: Awaited<ReturnType<typeof createWorkerWorkflowSignaler>> | undefined;
  let orchestrator: Awaited<ReturnType<typeof createOrchestratorWorkerRuntime>> = undefined;
  let workerBundle: Awaited<ReturnType<typeof createOpenGeniWorker>> | undefined;
  let turnCapacityMonitor: ReturnType<typeof startTurnCapacityMonitor> | undefined;
  let sessionRecoveryMonitor: ReturnType<typeof startSessionRecoveryMonitor> | undefined;
  let contextCompactionPendingMonitor:
    | ReturnType<typeof startContextCompactionPendingMonitor>
    | undefined;
  const schedules: Array<{ close: () => Promise<void> }> = [];
  let httpServer: ReturnType<typeof startWorkerHttpServer> | undefined;
  let memoryPressureGuard: TurnWorkerMemoryPressureGuard | undefined;
  let speakerModels: SpeakerModelsProvisioner | null = null;
  let pdfConverter: EditableArtifactPdfConverterHandle | null = null;

  try {
    const resolvedCatalog = await retryStartupDependency(
      "model catalog",
      () => resolveCatalogSettings(options.activityDependencies.db, settings),
      { ...retryOptions, onRetry },
    );
    observability.info("Opengeni model catalog resolved", {
      role: options.role,
      catalogSource: resolvedCatalog.source,
      catalogVersion: resolvedCatalog.version,
    });
    // ---- Postgres orchestrator: with default settings a dormant runtime that
    // passes everything through to Temporal and re-reads the cutover marker ----
    orchestrator = await retryStartupDependency(
      "Postgres orchestrator",
      () =>
        createOrchestratorWorkerRuntime({
          role: options.role,
          settings,
          db: options.activityDependencies.db,
          observability,
          shutdownTiming: resolveWorkerShutdownTiming(options.role, settings),
        }),
      { ...retryOptions, onRetry },
    );
    // ---- end Postgres orchestrator ----
    const needsSignaler =
      orchestrator?.engines.postgres === true ||
      options.role === "turn" ||
      !options.activityDependencies.wakeSessionWorkflow ||
      !options.activityDependencies.signalSessionAttemptQuiesced ||
      !options.activityDependencies.inspectSessionAttemptActivity ||
      !options.activityDependencies.signalCodexCapacityWorkflow ||
      !options.activityDependencies.startSandboxReaperWorkflow ||
      !options.activityDependencies.startVideoGenerationWorkflow ||
      !options.activityDependencies.startSessionTitleWorkflow ||
      !options.activityDependencies.startRecordingWorkflow;
    if (needsSignaler) {
      const activeOrchestrator = orchestrator;
      const temporalSignaler = () =>
        createWorkerWorkflowSignaler(settings, options.activityDependencies.db);
      signaler = await retryStartupDependency(
        "Temporal client",
        () =>
          activeOrchestrator
            ? activeOrchestrator.createSignaler(temporalSignaler)
            : temporalSignaler(),
        { ...retryOptions, onRetry },
      );
    }
    // ---- Postgres orchestrator jobs (docs/postgres-orchestrator.md §2.3) ----
    // Loaded only when this process runs the Postgres engine; the default
    // (Temporal-only) path opens and imports nothing here.
    // The orchestrator runtime resolved the engines, including the cutover marker.
    // (A process whose engine starts in place later opens them then: below.)
    const orchestratorEngines = orchestrator?.engines;
    // With a Temporal primary, starts of workspaces listed on Postgres go there.
    const temporalWorkflow = signaler?.temporalWorkflow;
    const routingOrchestrator = orchestrator;
    const jobRouting =
      routingOrchestrator && temporalWorkflow
        ? {
            temporalWorkflow: temporalWorkflow as unknown as OrchestratorRoutedStarter,
            primaryFor: (workspaceId: string | null) => routingOrchestrator.primaryFor(workspaceId),
            listed: (workspaceId: string) => routingOrchestrator.listed(workspaceId),
          }
        : undefined;
    // A dormant runtime's engine (Temporal primary) opens them with it,
    // below, also when it starts at once: they stop and start with it.
    const postgresJobs =
      orchestratorEngines?.postgres && !orchestrator?.worker.dormant
        ? await (
            await import("./orchestrator/jobs/worker-jobs")
          ).openPostgresWorkerJobs({
            settings,
            engines: orchestratorEngines,
            db: options.activityDependencies.db,
            role: options.role,
            observability,
            notifications: orchestrator?.notifications,
            ...(jobRouting ? { routing: jobRouting } : {}),
          })
        : undefined;
    if (postgresJobs) schedules.push(postgresJobs);
    const jobStarts = postgresJobs?.primary ? postgresJobs.starts : undefined;
    // Temporal primary with the Postgres engine running (now or once it starts
    // in place): jobs of workspaces listed to run on Postgres start there
    // (docs/postgres-orchestrator.md §3.1); everything else on Temporal. The
    // routed starts never start an id that runs on the other engine.
    let workspaceJobStarts = postgresJobs?.workspaceStarts;
    const routedOrchestrator = jobStarts ? undefined : orchestrator;
    // Every workspace-scoped start, routed by its workspace (or Temporal's own).
    // Until the engine's job starts are open (the engine is not running, or
    // is still opening in place), the start of a workspace held on Postgres
    // (or moving back) is refused (retryable), never sent to Temporal; one
    // whose move still waits for acknowledgement starts on Temporal, tracked.
    // A credential renewal, never held, goes to Temporal after looking its
    // id up on the Postgres engine (ATTEMPT_SCOPED_WORKER_STARTS).
    const workspaceStarts =
      routedOrchestrator && signaler
        ? workspaceRoutedWorkerStarts(
            signaler,
            () => workspaceJobStarts,
            (workspaceId) => routedOrchestrator.startsHeld?.(workspaceId) ?? false,
            temporalWorkflow
              ? createWorkerWorkflowStarts(
                  settings,
                  orchestratorTemporalFallbackStarter(temporalWorkflow, {
                    db: options.activityDependencies.db,
                    dbSchema: settings.dbSchema,
                    everyPolicy: true,
                  }),
                )
              : undefined,
          )
        : signaler;
    // ---- end Postgres orchestrator jobs ----
    const wakeSessionWorkflow =
      options.activityDependencies.wakeSessionWorkflow ?? signaler?.wakeSessionWorkflow;
    const signalSessionAttemptQuiesced =
      options.activityDependencies.signalSessionAttemptQuiesced ??
      signaler?.signalSessionAttemptQuiesced;
    const inspectSessionAttemptActivity =
      options.activityDependencies.inspectSessionAttemptActivity ??
      signaler?.inspectSessionAttemptActivity;
    const signalCodexCapacityWorkflow =
      options.activityDependencies.signalCodexCapacityWorkflow ??
      signaler?.signalCodexCapacityWorkflow;
    const startSandboxReaperWorkflow =
      options.activityDependencies.startSandboxReaperWorkflow ??
      jobStarts?.startSandboxReaperWorkflow ??
      signaler?.startSandboxReaperWorkflow;
    const startVideoGenerationWorkflow =
      options.activityDependencies.startVideoGenerationWorkflow ??
      jobStarts?.startVideoGenerationWorkflow ??
      workspaceStarts?.startVideoGenerationWorkflow;
    const startSessionTitleWorkflow =
      options.activityDependencies.startSessionTitleWorkflow ??
      jobStarts?.startSessionTitleWorkflow ??
      workspaceStarts?.startSessionTitleWorkflow;
    const startRecordingWorkflow =
      options.activityDependencies.startRecordingWorkflow ??
      jobStarts?.startRecordingWorkflow ??
      workspaceStarts?.startRecordingWorkflow;
    // Optional: without it, run credentials end with their turn, as before.
    const startBackgroundCommandCredentialRenewal =
      options.activityDependencies.startBackgroundCommandCredentialRenewal ??
      jobStarts?.startBackgroundCommandCredentialRenewal ??
      workspaceStarts?.startBackgroundCommandCredentialRenewal ??
      null;
    // Optional: hosts without a Temporal client simply skip automatic rebuilds.
    const startRigProviderImageRefresh =
      options.activityDependencies.startRigProviderImageRefresh ??
      jobStarts?.startRigProviderImageRefresh ??
      workspaceStarts?.startRigProviderImageRefresh ??
      null;
    // Optional: without it, documents wait for their turn in the worker.
    const startDocumentIndexRound =
      options.activityDependencies.startDocumentIndexRound ??
      jobStarts?.startDocumentIndexRound ??
      workspaceStarts?.startDocumentIndexRound ??
      null;
    // Optional: a host that cannot ask every engine leaves lost verifications
    // as they are.
    const inspectRigVerificationRun =
      options.activityDependencies.inspectRigVerificationRun ??
      (temporalWorkflow || orchestratorEngines?.temporal === false
        ? createRigVerificationRunInspector({
            temporal: temporalWorkflow ?? null,
            postgresRun: orchestratorRetainedRuns(
              options.activityDependencies.db,
              settings.dbSchema,
            ),
          })
        : null);
    if (
      !wakeSessionWorkflow ||
      !signalSessionAttemptQuiesced ||
      !inspectSessionAttemptActivity ||
      !signalCodexCapacityWorkflow ||
      !startSandboxReaperWorkflow ||
      !startVideoGenerationWorkflow ||
      !startSessionTitleWorkflow ||
      !startRecordingWorkflow
    ) {
      throw new Error("Opengeni worker lifecycle could not resolve its workflow signalers");
    }
    const workerActivityDependencies: ActivityDependencies = {
      ...options.activityDependencies,
      settings,
      observability,
      wakeSessionWorkflow,
      signalSessionAttemptQuiesced,
      inspectSessionAttemptActivity,
      signalCodexCapacityWorkflow,
      startSandboxReaperWorkflow,
      startVideoGenerationWorkflow,
      startSessionTitleWorkflow,
      startRecordingWorkflow,
      startRigProviderImageRefresh,
      startDocumentIndexRound,
      inspectRigVerificationRun,
      startBackgroundCommandCredentialRenewal,
      requestWorkerDrain: () => {
        if (!cleanupContainment) throw new Error("worker cleanup containment is not initialized");
        return cleanupContainment.request();
      },
    };
    workerBundle = await createOpenGeniWorker({
      role: options.role,
      settings,
      ...(options.activities ? { activities: options.activities } : {}),
      ...(options.workflowBundle ? { workflowBundle: options.workflowBundle } : {}),
      ...(orchestrator ? { orchestrator: orchestrator.worker } : {}),
      activityDependencies: workerActivityDependencies,
    });
    // Postgres orchestrator jobs run the same activities.
    const jobActivities = async () =>
      (options.activities as Record<string, unknown> | undefined) ??
      (await createDefaultWorkerActivities(options.role, workerActivityDependencies));
    await postgresJobs?.run(await jobActivities());
    // ---- Postgres orchestrator: when the cutover marker appears mid-run, the
    // engine starts in place; its job lanes, the schedule tick and (on the
    // worker that owns them) the internal crons start with it. ----
    const dormantOrchestrator = orchestrator;
    if (!postgresJobs && dormantOrchestrator?.onActivated) {
      openPostgresWorkerJobsInPlace({
        onActivated: (start) => dormantOrchestrator.onActivated!(start),
        open: async () =>
          await (
            await import("./orchestrator/jobs/worker-jobs")
          ).openPostgresWorkerJobs({
            settings,
            engines: dormantOrchestrator.engines,
            db: options.activityDependencies.db,
            role: options.role,
            observability,
            notifications: dormantOrchestrator.notifications,
            ...(jobRouting ? { routing: jobRouting } : {}),
          }),
        routed: (starts) => {
          workspaceJobStarts = starts;
        },
        run: async (jobs) => {
          await jobs.run(await jobActivities());
          const internal = workerOwnsInternalSchedules(options.role, options.internalSchedules)
            ? await jobs.startInternalSchedules({
                observability,
                bus: options.activityDependencies.bus,
                ...(options.activityDependencies.documentServices
                  ? { documentServices: options.activityDependencies.documentServices }
                  : {}),
              })
            : undefined;
          observability.info("Postgres orchestrator job lanes and schedules started in place", {
            role: options.role,
          });
          return internal;
        },
      });
    }
    // ---- end Postgres orchestrator ----

    if (options.role === "turn") {
      if (!signaler) {
        throw new Error("Turn worker capacity monitor could not resolve its Temporal stats client");
      }
      const statsClient = signaler;
      const identity = workerBundle.turnQueueIdentity;
      if (!identity)
        throw new Error("Turn worker did not expose its actual Temporal queue identity");
      turnCapacityMonitor = startTurnCapacityMonitor({
        observability,
        read: (readOptions) => statsClient.getTurnTaskQueueStats(readOptions, identity),
        identity,
      });
    } else {
      // Without a baked copy, fetch the speaker models in the background;
      // meetings that use them wait for the copy (activities/recordings.ts).
      speakerModels = startSpeakerModelsProvisioner({
        role: options.role,
        settings,
        observability,
      });
      // PDF export: converts the materializer's DOCX/PPTX with this image's
      // LibreOffice. Off unless the deployment offers PDF export.
      pdfConverter = startEditableArtifactPdfConverter({ settings, observability });
      sessionRecoveryMonitor = startSessionRecoveryMonitor({
        observability,
        read: async () => await summarizeSessionRecoveryBacklog(options.activityDependencies.db),
      });
      contextCompactionPendingMonitor = startContextCompactionPendingMonitor({
        observability,
        read: async () => await getContextCompactionPendingSummary(options.activityDependencies.db),
      });
    }

    // ---- Postgres orchestrator: the Temporal cadences below start Temporal
    // workflows, so they run only where Temporal runs and is the primary for
    // new work (the coordinator pumps the session wake outbox itself). With the
    // Postgres engine, its pg-boss crons and cadences start jobs when it is the
    // primary (after removing the Temporal Schedules), or are removed so it
    // only drains. ----
    const temporalRuns = orchestrator?.engines.temporal !== false;
    if (workerOwnsInternalSchedules(options.role, options.internalSchedules) && postgresJobs) {
      if (postgresJobs.primary && temporalRuns) {
        await retryStartupDependency(
          "Temporal schedule removal (internal schedules)",
          () => deleteInternalTemporalSchedules(settings, observability),
          { ...retryOptions, onRetry },
        );
      }
      schedules.push(
        await postgresJobs.startInternalSchedules({
          observability,
          bus: options.activityDependencies.bus,
          ...(options.activityDependencies.documentServices
            ? { documentServices: options.activityDependencies.documentServices }
            : {}),
        }),
      );
    }
    if (
      temporalRuns &&
      !postgresJobs?.primary &&
      workerOwnsInternalSchedules(options.role, options.internalSchedules)
    ) {
      schedules.push(
        await retryStartupDependency(
          "Temporal schedule (file upload reaper)",
          () => registerFileUploadReaperSchedule(settings, observability),
          { ...retryOptions, onRetry },
        ),
      );
      schedules.push(
        await retryStartupDependency(
          "Temporal schedule (session storage maintenance)",
          () => registerSessionStorageMaintenanceSchedule(settings, observability),
          { ...retryOptions, onRetry },
        ),
      );
      schedules.push(
        await retryStartupDependency(
          "work-checked maintenance cadences",
          () =>
            startInternalMaintenanceCadences({
              settings,
              observability,
              db: options.activityDependencies.db,
              bus: options.activityDependencies.bus,
              ...(options.activityDependencies.documentServices
                ? { documentServices: options.activityDependencies.documentServices }
                : {}),
            }),
          { ...retryOptions, onRetry },
        ),
      );
    }

    if (options.http !== false) {
      const onDegraded =
        options.onDegradedDatabasePosture ?? reportRuntimeDatabaseDegraded(observability, "worker");
      const databaseReadyOn = (db: Database, readCatalog: () => Promise<unknown>) =>
        dbReadyCheck(
          db,
          options.databasePosture,
          async () => {
            await readCatalog();
          },
          onDegraded,
        );
      const readinessDb = options.http?.readinessDb ?? options.activityDependencies.db;
      const databaseReady = options.http?.readinessPool
        ? options.http.readinessPool.check((db) =>
            // In a transaction, so an abandoned read is cancelled on the server too.
            databaseReadyOn(db, () => db.transaction((tx) => resolveCatalogSettings(tx, settings))),
          )
        : databaseReadyOn(readinessDb, () => resolveCatalogSettings(readinessDb, settings));
      httpServer = startWorkerHttpServer({
        settings,
        observability,
        checks: {
          db: databaseReady,
          nats: natsReadyCheck(options.activityDependencies.bus),
          ...orchestratorReadinessChecks(orchestrator, workerBundle.connection, temporalReadyCheck),
        },
        ...(options.http?.readinessTimeoutMs ? { timeoutMs: options.http.readinessTimeoutMs } : {}),
        lifecycle: { role: options.role, state: () => lifecycle?.state() ?? "starting" },
      });
    }
  } catch (error) {
    await speakerModels?.close();
    await pdfConverter?.close();
    workerBundle?.activityTelemetry?.closeIfNeverRun();
    httpServer?.stop(true);
    await Promise.allSettled([
      turnCapacityMonitor?.close(),
      sessionRecoveryMonitor?.close(),
      contextCompactionPendingMonitor?.close(),
      workerBundle?.connection.close(),
      signaler?.close(),
      orchestrator?.close(),
      ...schedules.map((schedule) => schedule.close()),
    ]);
    throw error;
  }

  const activeWorkerBundle = workerBundle;
  const activeSignaler = signaler;
  const activeOrchestrator = orchestrator;
  if (!activeWorkerBundle) {
    throw new Error("Opengeni worker service initialization did not complete");
  }

  const inFlightActivities = activeWorkerBundle.worker.inFlightActivities?.bind(
    activeWorkerBundle.worker,
  );
  cleanupContainment = createWorkerCleanupContainment({
    drain: () => lifecycle?.drain("stalled turn finalization") ?? false,
    ...(options.terminateWorker ? { terminate: options.terminateWorker } : {}),
    ...(inFlightActivities ? { inFlightActivities } : {}),
    observability,
    // A stalled cleanup drains peers through the ordinary turn sequence:
    // natural grace, WORKER_SHUTDOWN checkpoint, SDK force stop. Terminate
    // only after that sequence had its chance; the control role keeps its
    // original 100-second containment.
    ...(options.role === "turn"
      ? { timeoutMs: activeWorkerBundle.shutdownTiming.processExitDeadlineMs }
      : {}),
  });
  const activeCleanupContainment = cleanupContainment;
  lifecycle = createWorkerServiceLifecycle({
    cleanupContainmentRequested: activeCleanupContainment.requested,
    processExitDeadlineMs: activeWorkerBundle.shutdownTiming.processExitDeadlineMs,
    // Only a host that exits the process may stop with a stalled finalizer
    // still executing; the exit is what ends that JavaScript.
    ...(options.terminateWorker
      ? { contained: activeCleanupContainment.contained, terminateWorker: options.terminateWorker }
      : {}),
    ...(options.onDrainStarted ? { onDrainStarted: options.onDrainStarted } : {}),
    role: options.role,
    worker: {
      shutdown: () => activeWorkerBundle.worker.shutdown(),
      ...(inFlightActivities ? { inFlightActivities } : {}),
      run: async () => {
        await activeWorkerBundle.worker.run();
        if (!inFlightActivities?.()) activeCleanupContainment.finished();
      },
    },
    observability,
    closeOwnedResources: async () => {
      memoryPressureGuard?.close();
      // Let an interrupted download remove its staging directory first.
      await speakerModels?.close();
      await pdfConverter?.close();
      closeWorkerHttpAfterActivityExecution(activeWorkerBundle.activityTelemetry, () =>
        httpServer?.stop(true),
      );
      await Promise.all(
        [
          () => turnCapacityMonitor?.close(),
          () => sessionRecoveryMonitor?.close(),
          () => contextCompactionPendingMonitor?.close(),
          () => activeWorkerBundle.connection.close(),
          () => activeSignaler?.close(),
          () => activeOrchestrator?.close(),
          ...schedules.map((schedule) => () => schedule.close()),
        ]
          .map((close) => closeWithinBudget(close))
          // A subscription token refresh outlives the turn that started it, and
          // only this process holds the new token until it is stored. The
          // host closes the database after this.
          .concat(closeWithinBudget(settleSubscriptionRefreshes, SUBSCRIPTION_REFRESH_SETTLE_MS)),
      );
    },
    onReady: () => {
      observability.info("Opengeni worker listening", {
        role: options.role,
        temporalTaskQueue:
          options.role === "control"
            ? settings.temporalTaskQueue
            : turnTaskQueue(settings.temporalTaskQueue),
        ...(options.role === "turn"
          ? turnWorkerConcurrencyLogFields(settings)
          : {
              concurrencyMode: "fixed",
              maxConcurrentTurns: CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES,
              targetCpuUsage: null,
              targetMemoryUsage: null,
            }),
        maxConcurrentWorkflowTaskExecutions:
          options.role === "control" ? CONTROL_WORKER_MAX_CONCURRENT_WORKFLOW_TASKS : 0,
        maxCachedWorkflows: options.role === "control" ? CONTROL_WORKER_MAX_CACHED_WORKFLOWS : 0,
        httpPort: options.http === false ? null : settings.workerHttpPort,
      });
    },
  });
  const activeLifecycle = lifecycle;

  if (turnWorkerMemoryPressureGuardEnabled(options.role, settings)) {
    try {
      memoryPressureGuard = createTurnWorkerMemoryPressureGuard({
        settings,
        observability,
        drain: () => {
          if (!activeLifecycle.drain("memory pressure guard")) {
            throw new Error("worker shutdown request failed");
          }
        },
      });
    } catch (error) {
      await activeLifecycle.close();
      throw error;
    }
  }

  return {
    role: options.role,
    worker: activeWorkerBundle.worker,
    connection: activeWorkerBundle.connection,
    shutdownTiming: activeWorkerBundle.shutdownTiming,
    state: activeLifecycle.state,
    run: activeLifecycle.run,
    drain: (reason) => {
      activeLifecycle.drain(reason);
    },
    close: activeLifecycle.close,
  };
}

export type RunOpenGeniWorkerOptions = OpenGeniWorkerServiceOptions & {
  /** Defaults to SIGTERM and SIGINT. Pass false when the host owns process signals. */
  shutdownSignals?: false | ReadonlyArray<"SIGTERM" | "SIGINT">;
  /** Called after a handled shutdown signal has requested the drain. The
   * standalone entry arms its process exit deadline here. */
  onShutdownSignal?: (signal: "SIGTERM" | "SIGINT") => void;
};

/** Start, drain, and close one embedded worker process. */
export async function runOpenGeniWorker(options: RunOpenGeniWorkerOptions): Promise<void> {
  const service = await createOpenGeniWorkerService(options);
  // Reclaim multi-gigabyte workspace archive spools left by a previous worker
  // process that stopped mid-capture/upload. Only provably dead owners' spools
  // are removed, so peers sharing this TMPDIR are unaffected.
  void import("@opengeni/runtime/sandbox")
    .then(({ sweepOrphanedHostArchiveTemporaryDirectoriesOnce }) =>
      sweepOrphanedHostArchiveTemporaryDirectoriesOnce(),
    )
    .then((removed) => {
      if (removed.length > 0) {
        options.activityDependencies.observability?.info(
          "worker removed orphaned workspace archive spools",
          { count: removed.length },
        );
      }
    })
    .catch(() => undefined);
  const signals =
    options.shutdownSignals === false ? [] : (options.shutdownSignals ?? ["SIGTERM", "SIGINT"]);
  const handlers = signals.map((signal) => {
    const handler = () => {
      service.drain(signal);
      options.onShutdownSignal?.(signal);
    };
    process.on(signal, handler);
    return { signal, handler };
  });
  try {
    await service.run();
  } finally {
    for (const { signal, handler } of handlers) {
      process.off(signal, handler);
    }
    await service.close();
  }
}

export async function startWorker() {
  const role = process.env.OPENGENI_WORKER_ROLE;
  if (role !== "control" && role !== "turn") {
    throw new Error("OPENGENI_WORKER_ROLE must be explicitly set to 'control' or 'turn'");
  }
  const settings = getSettings();
  const observability = createObservability(settings, { component: `worker-${role}` });
  // A rollout's SIGTERM starts the role's drain (natural grace, WORKER_SHUTDOWN
  // checkpoint, SDK force stop). Whatever happens after that, this process
  // exits shortly after the force time and before the pod's termination grace,
  // instead of waiting for SIGKILL: a resource close that never settles or a
  // leftover referenced handle must not hold a terminating pod.
  const shutdownTiming = resolveWorkerShutdownTiming(role, settings);
  let disarmExitDeadline: (() => void) | undefined;
  const armExitDeadline = () => {
    if (disarmExitDeadline) return;
    disarmExitDeadline = armWorkerProcessExitDeadline({
      deadlineMs: shutdownTiming.processExitDeadlineMs,
      onExpired: () => {
        try {
          observability.error("worker shutdown exceeded its exit deadline; exiting", {
            surface: "worker_shutdown",
            outcome: "exit_deadline",
            durationMs: shutdownTiming.processExitDeadlineMs,
          });
        } finally {
          process.exit(1);
        }
      },
    });
  };
  // Before any NativeConnection: SDK and core logs become structured lines.
  installTemporalRuntimeLogging(observability);
  // `kill -USR2 <pid>` samples this process for 30 s and logs where the event
  // loop was busy, so stalls can be attributed on a live worker.
  installCpuSamplingSignal({
    log: (message, attributes) => observability.info(message, attributes),
  });
  // A long block of the event loop is logged with the step that was running.
  installEventLoopBlockLog({
    log: (message, attributes) => observability.warn(message, attributes),
  });
  // The Agents SDK also listens for unhandled rejections and exits the process.
  // Keep detached SDK/transport promises observational here: durable turn
  // activity boundaries own failures, while process exit causes cross-session
  // lease loss for every turn assigned to this shared worker pod.
  const disposeUnhandledRejectionBoundary = installWorkerUnhandledRejectionBoundary();
  const retryOptions = {
    ...startupRetryOptions(settings),
    onWaiting: (event: StartupDependencyWaitingEvent) =>
      logStartupDependencyWaiting(observability, event),
  };
  const onRetry = (event: Parameters<typeof logStartupDependencyRetry>[1]) =>
    logStartupDependencyRetry(observability, event);
  const searchPath = dbSearchPath(settings);
  // Runtime login only: the files rotate this URL's password in place.
  const poolOptions = {
    ...databasePoolOptions(settings),
    ...databasePasswordFileOptions(settings),
  };
  const credentialEvents = (pool: string) => observeDatabaseCredentialEvents(pool, observability);
  assertConnectionSettings(settings);
  const dbClient = createDb(settings.databaseUrl, {
    serviceName: `worker-${role}`,
    ...(searchPath ? { searchPath } : {}),
    rlsStrategy: settings.rlsStrategy,
    ...poolOptions,
    onCredentialEvent: credentialEvents("worker"),
    max: settings.workerDatabasePoolMax,
    poolObserver: observeDatabasePool(observability, "worker"),
    ...countUnansweredQueries(settings, observability, "worker"),
    // Turns arrive less often than the idle timeout, so without warm
    // connections each claim's parallel reads open new, cold backends.
    warmConnections: workerDatabaseWarmConnections(role, settings),
  });
  // Readiness must prove PostgreSQL independently of activity demand. Sharing
  // the default application pool makes the probe wait behind live turns when
  // all its slots are occupied, even while PostgreSQL itself is healthy. Since
  // Kubernetes readiness cannot stop Temporal polling, that false negative
  // only wedges rollouts and service health; reserve one probe connection.
  // It is replaced when it stops answering.
  const readinessPool = createReadinessPool(
    () =>
      createDb(settings.databaseUrl, {
        serviceName: `worker-${role}`,
        ...(searchPath ? { searchPath } : {}),
        rlsStrategy: settings.rlsStrategy,
        ...poolOptions,
        onCredentialEvent: credentialEvents("worker-readiness"),
        max: 1,
      }),
    { probeTimeoutMs: WORKER_READINESS_PROBE_TIMEOUT_MS },
  );
  const databasePosture = {
    rlsStrategy: settings.rlsStrategy,
    expectedRole: settings.runtimeDatabaseRole,
    targetSchema: settings.dbSchema.trim() || "public",
  } as const;
  // One reporter for startup and readiness, so a degraded posture logs once.
  const reportDegradedPosture = reportRuntimeDatabaseDegraded(observability, "worker");
  const controlPlaneAuth = resolveNatsComponentAuth(settings, "worker");
  let bus: Awaited<ReturnType<typeof createNatsEventBus>> | undefined;
  try {
    await retryStartupDependency(
      "PostgreSQL runtime posture",
      () => assertRuntimeDatabaseReadiness(dbClient.db, databasePosture, reportDegradedPosture),
      { ...retryOptions, onRetry, shouldRetry: isRetryableRuntimeDatabaseStartupError },
    );
    bus = await retryStartupDependency(
      "NATS",
      () =>
        createNatsEventBus(
          settings.natsUrl,
          controlPlaneAuth
            ? { user: controlPlaneAuth.user, pass: controlPlaneAuth.password }
            : undefined,
          controlSignedEventBusOptions(settings, {
            ...observabilityEventBusOptions(observability),
            ...(settings.natsClusterSize ? { clusterSize: settings.natsClusterSize } : {}),
          }),
        ),
      { ...retryOptions, onRetry },
    );
    await runOpenGeniWorker({
      role,
      terminateWorker: () => process.exit(1),
      onDrainStarted: armExitDeadline,
      settings,
      databasePosture,
      onDegradedDatabasePosture: reportDegradedPosture,
      http: { readinessPool },
      activityDependencies: {
        observability,
        db: dbClient.db,
        bus,
      },
    });
  } finally {
    const closes = await Promise.all(
      (
        [
          ["external_vaults", () => closeNativeExternalVaultProviders()],
          ["nats", () => bus?.close()],
          ["readiness_database", () => readinessPool.close()],
          ["database", () => dbClient.close()],
        ] as const
      ).map(async ([reason, close]) => [reason, await closeWithinBudget(close)] as const),
    );
    for (const [reason, outcome] of closes) {
      if (outcome === "timed_out") {
        observability.warn("worker resource close exceeded its budget", {
          surface: "worker_shutdown",
          outcome,
          reason,
        });
      }
    }
    // Final shutdown spans and logs are best-effort and bounded.
    await closeWithinBudget(() => observability.flush(1_000));
    disposeUnhandledRejectionBoundary();
    // Shutdown completed within the deadline; the entry point exits next.
    disarmExitDeadline?.();
  }
}

if (import.meta.main) {
  await runWorkerProcessEntrypoint(startWorker);
}
