/**
 * The workflows the Postgres orchestrator runs as jobs
 * (docs/postgres-orchestrator.md, "Jobs"): where each workflow type runs, its
 * first step, and every Temporal activity option the ported workflows use.
 * The API and the worker pass this same catalogue to the engine, so every
 * starter and worker agrees; the worker defines the steps themselves.
 */
import {
  WORKFLOW_ACTIVITY_OPTIONS,
  type WorkflowActivityName,
  type WorkflowActivityOptions,
} from "./workflow-activity-options";

/** A Temporal activity's options in pg-boss units (the engine's OrchestratorStepPolicy). */
export type OrchestratorStepPolicy = {
  startToCloseSeconds: number;
  heartbeatSeconds?: number;
  /** Temporal maximumAttempts; 0 is unlimited. */
  maximumAttempts: number;
  initialIntervalSeconds: number;
  /** Temporal maximumInterval (its default is 100 x initialInterval). */
  maximumIntervalSeconds: number;
};

/** Where a workflow type runs and its first step (the engine's OrchestratorWorkflowEntry). */
export type OrchestratorWorkflowEntry = {
  lane: "control" | "lifecycle" | "browser" | "turn";
  firstStep: string;
  policy: OrchestratorStepPolicy;
  /** Extra attempt so a lost last attempt still runs the step's failure handling. */
  extraAttempts?: number;
  /**
   * A run waiting to repeat its first step may start over from its input on
   * Temporal when its workspace moves back (a stateless reconcile loop).
   */
  restartSafe?: boolean;
};

/** Temporal's activity options in pg-boss units (Temporal's retry defaults: 1 s initial, 100 x initial maximum, unlimited attempts). */
function stepPolicy(options: WorkflowActivityOptions): OrchestratorStepPolicy {
  const initialIntervalSeconds = (options.retry?.initialInterval ?? 1_000) / 1_000;
  return {
    startToCloseSeconds: options.startToCloseTimeout / 1_000,
    maximumAttempts: options.retry?.maximumAttempts ?? 0,
    initialIntervalSeconds,
    maximumIntervalSeconds:
      (options.retry?.maximumInterval ?? 100 * initialIntervalSeconds * 1_000) / 1_000,
    ...(options.heartbeatTimeout !== undefined
      ? { heartbeatSeconds: options.heartbeatTimeout / 1_000 }
      : {}),
  };
}

/**
 * Every Temporal activity option the ported workflows use, by step name: the
 * same WORKFLOW_ACTIVITY_OPTIONS the Temporal workflows pass to
 * proxyActivities, plus the orchestration bookkeeping steps that call no
 * activity.
 */
export const ORCHESTRATOR_STEP_POLICIES = {
  ...(Object.fromEntries(
    Object.entries(WORKFLOW_ACTIVITY_OPTIONS).map(([name, options]) => [name, stepPolicy(options)]),
  ) as Record<WorkflowActivityName, OrchestratorStepPolicy>),
  orchestrate: stepPolicy({
    startToCloseTimeout: 60_000,
    retry: { initialInterval: 1_000, maximumInterval: 30_000 },
  }),
};
export type OrchestratorStepPolicyName = keyof typeof ORCHESTRATOR_STEP_POLICIES;

const entry = (
  lane: OrchestratorWorkflowEntry["lane"],
  firstStep: string,
  policy: OrchestratorStepPolicyName,
  extraAttempts = 0,
): OrchestratorWorkflowEntry => ({
  lane,
  firstStep,
  policy: ORCHESTRATOR_STEP_POLICIES[policy],
  ...(extraAttempts ? { extraAttempts } : {}),
});

export const ORCHESTRATOR_WORKFLOWS: Readonly<Record<string, OrchestratorWorkflowEntry>> = {
  accountDeletionWorkflow: entry("control", "advance", "advanceAccountDeletion"),
  backgroundCommandCredentialsWorkflow: entry(
    "lifecycle",
    "renew",
    "renewBackgroundCommandCredentials",
    1,
  ),
  browserDeadlineCheckpointSweepWorkflow: entry("browser", "list", "listDueBrowserCheckpoints"),
  browserDeadlineCheckpointWorkflow: entry(
    "browser",
    "checkpoint",
    "checkpointBrowserBeforeDeadline",
  ),
  documentIndexWorkflow: entry("control", "index", "indexDocument"),
  fileUploadReaperWorkflow: entry("control", "sweep", "fileUploadSweep", 1),
  knowledgeIndexingWorkflow: entry("control", "index", "indexKnowledge"),
  knowledgeFileReadWorkflow: entry("control", "read", "readKnowledgeFile"),
  orgAgentPublishMoveWorkflow: entry("control", "begin", "orgAgentPublishMove", 1),
  recordingTranscriptWorkflow: entry("control", "transcribe", "transcribeRecordingVersion", 1),
  recordingDeletionWorkflow: entry("control", "archive", "recordingMedia"),
  recordingSpeakerScanWorkflow: entry("control", "scan", "scanRecordingSpeakers", 1),
  recordingImportedSummaryWorkflow: entry("control", "summarize", "summarizeImportedRecording"),
  browserRecordingVideoWorkflow: entry("control", "create", "browserRecordingVideo"),
  rigVerificationWorkflow: entry("control", "verify", "verifyRig"),
  sandboxReaperWorkflowV2: entry("lifecycle", "prepare", "prepareSandboxLeaseSweep"),
  sandboxDrainWorkflow: entry("lifecycle", "drain", "drainSandboxLeaseFast"),
  sandboxReaperMaintenanceWorkflow: entry("lifecycle", "maintain", "maintainSandboxLeaseSweep", 1),
  sandboxIdleCheckpointSweepWorkflow: entry("lifecycle", "list", "listIdleSandboxCheckpoints"),
  sandboxIdleCheckpointWorkflow: entry(
    "lifecycle",
    "checkpoint",
    "checkpointIdleSandboxLeaseFast",
    1,
  ),
  sandboxReaperWorkflow: entry("lifecycle", "reap", "reapSandboxLeases"),
  scheduledTaskFireWorkflow: entry("control", "reserve", "reserveScheduledTaskStartSlot", 1),
  sessionArchiveRequestWorkflow: entry("control", "stop", "stopArchivedSessionWork"),
  sessionArchiveRestoreWorkflow: entry("control", "restore", "restoreArchivedSessions"),
  sessionStorageMaintenanceWorkflow: entry("control", "maintain", "maintainSessionStorage", 1),
  // Stateless reconcile loops: every pass reads the current state again.
  sessionTitleWorkflow: {
    ...entry("turn", "reconcile", "reconcileSessionTitle"),
    restartSafe: true,
  },
  siteAuthMaintenanceWorkflow: entry("control", "maintain", "maintainSiteAuth"),
  transientObjectDeletionWorkflow: entry("control", "delete", "deleteTransientObjects"),
  videoGenerationWorkflow: {
    ...entry("turn", "reconcile", "reconcileVideoGeneration"),
    restartSafe: true,
  },
  sessionWorkflowWakeDispatcherWorkflow: entry(
    "control",
    "dispatch",
    "dispatchSessionWorkflowWakes",
  ),
  sessionWorkflowWakeMaintenanceWorkflow: entry(
    "control",
    "maintain",
    "maintainSessionWorkflowWakes",
  ),
};

/** The session workflow's turn activity, which the turn runner runs. */
export const ORCHESTRATOR_TURN_ACTIVITY = {
  workflowType: "sessionWorkflow",
  activityType: "runAgentTurn",
} as const;

/** The wake-outbox delivery a Postgres control worker runs in place of the dispatcher workflow. */
export const ORCHESTRATOR_WAKE_DISPATCHER = {
  workflowType: "sessionWorkflowWakeDispatcherWorkflow",
  workflowId: "session-workflow-wake-dispatcher",
  activityType: "dispatchSessionWorkflowWakes",
} as const;
