/**
 * The workflows the Postgres orchestrator runs as jobs
 * (docs/postgres-orchestrator.md, "Jobs"): where each workflow type runs, its
 * first step, and every Temporal activity option the ported workflows use.
 * The API and the worker pass this same catalogue to the engine, so every
 * starter and worker agrees; the worker defines the steps themselves.
 */

/** A Temporal activity's options in the job engine's units (the engine's OrchestratorStepPolicy). */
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
};

const minutes = (value: number) => value * 60;
const unlimited = (
  startToCloseSeconds: number,
  initialIntervalSeconds = 1,
  maximumIntervalSeconds = 100 * initialIntervalSeconds,
  heartbeatSeconds?: number,
): OrchestratorStepPolicy => ({
  startToCloseSeconds,
  maximumAttempts: 0,
  initialIntervalSeconds,
  maximumIntervalSeconds,
  ...(heartbeatSeconds !== undefined ? { heartbeatSeconds } : {}),
});
const limited = (
  maximumAttempts: number,
  startToCloseSeconds: number,
  initialIntervalSeconds = 1,
  maximumIntervalSeconds = 100 * initialIntervalSeconds,
  heartbeatSeconds?: number,
): OrchestratorStepPolicy => ({
  startToCloseSeconds,
  maximumAttempts,
  initialIntervalSeconds,
  maximumIntervalSeconds,
  ...(heartbeatSeconds !== undefined ? { heartbeatSeconds } : {}),
});

/**
 * Every Temporal activity option the ported workflows use, by step name.
 * Values are the proxyActivities options in apps/worker/src/workflows.
 */
export const ORCHESTRATOR_STEP_POLICIES = {
  // document-index.ts / activities.ts documentActivity
  indexDocument: limited(1, minutes(30)),
  // knowledge-indexing.ts
  indexKnowledge: limited(1, minutes(5), 1, 100, 60),
  // account-deletion.ts
  advanceAccountDeletion: unlimited(90, 10, minutes(5)),
  // site-auth-maintenance.ts
  maintainSiteAuth: limited(1, minutes(5), 1, 100, 60),
  // session-storage.ts
  maintainSessionStorage: limited(1, minutes(15), 1, 100, 60),
  archiveIdleSessions: limited(1, minutes(60), 1, 100, 60),
  // session-title.ts (turn queue)
  reconcileSessionTitle: limited(3, 60, 1, 10),
  // transient-object-deletion.ts
  deleteTransientObjects: limited(50, minutes(2), 30, minutes(60)),
  // rig-verification.ts
  verifyRig: limited(1, minutes(15), 1, 100, 10),
  // video-generation.ts (turn queue)
  reconcileVideoGeneration: limited(3, minutes(20), 1, 30),
  // file-upload-reaper.ts: each sweep is one attempt of at most five minutes
  fileUploadSweep: limited(1, minutes(5)),
  // browser-deadline-checkpoint.ts
  listDueBrowserCheckpoints: unlimited(minutes(5), 1, 100, 20),
  checkpointBrowserBeforeDeadline: unlimited(minutes(25), 1, 30, 20),
  // workflow-wake.ts
  dispatchSessionWorkflowWakes: unlimited(minutes(5), 1, 30, 15),
  maintainSessionWorkflowWakes: unlimited(minutes(5), 1, 30, 60),
  // scheduled-tasks.ts
  reserveScheduledTaskStartSlot: limited(2, 10),
  dispatchScheduledTaskRun: limited(5, minutes(2), 1, 30),
  recordScheduledTaskDispatchFailure: unlimited(minutes(2)),
  // session-archive-request.ts
  stopArchivedSessionWork: unlimited(minutes(2), 5, minutes(2)),
  storeArchivedSession: limited(30, minutes(30), 15, minutes(5)),
  restoreArchivedSessions: limited(20, minutes(30), 15, minutes(5)),
  // org-agent-publish-move.ts
  orgAgentPublishMove: limited(10, minutes(10), 5, minutes(2)),
  // recordings.ts
  transcribeRecordingVersion: limited(6, minutes(12 * 60), 30, minutes(15), minutes(3)),
  failRecordingTranscript: unlimited(60, 5, minutes(5)),
  recordingMedia: limited(50, minutes(10), 30, minutes(60), minutes(2)),
  summarizeImportedRecording: limited(5, minutes(5), 10, minutes(5), minutes(2)),
  scanRecordingSpeakers: limited(3, minutes(20), 30, minutes(5), minutes(2)),
  browserRecordingVideo: limited(6, minutes(30), 10, minutes(5), minutes(10)),
  failBrowserRecording: unlimited(60, 5, minutes(5)),
  // sandbox-reaper.ts
  prepareSandboxLeaseSweep: unlimited(minutes(5), 1, 30, 20),
  drainSandboxLeaseFast: unlimited(minutes(5), 1, 30, 20),
  drainSandboxLeaseExtended: unlimited(minutes(65), 1, 30, 20),
  maintainSandboxLeaseSweep: limited(1, minutes(5), 1, 100, 20),
  listIdleSandboxCheckpoints: limited(3, minutes(5), 1, 30, 20),
  checkpointIdleSandboxLeaseFast: limited(3, minutes(5), 1, 30, 20),
  checkpointIdleSandboxLeaseExtended: limited(3, minutes(65), 1, 30, 20),
  reapSandboxLeases: limited(1, minutes(65)),
  // Orchestration bookkeeping steps that call no activity.
  orchestrate: unlimited(60, 1, 30),
} satisfies Record<string, OrchestratorStepPolicy>;
export type OrchestratorStepPolicyName = keyof typeof ORCHESTRATOR_STEP_POLICIES;

/** Exact policies are checked against the workflow sources by the worker's job tests. */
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
  browserDeadlineCheckpointSweepWorkflow: entry("browser", "list", "listDueBrowserCheckpoints"),
  browserDeadlineCheckpointWorkflow: entry(
    "browser",
    "checkpoint",
    "checkpointBrowserBeforeDeadline",
  ),
  documentIndexWorkflow: entry("control", "index", "indexDocument"),
  fileUploadReaperWorkflow: entry("control", "sweep", "fileUploadSweep"),
  knowledgeIndexingWorkflow: entry("control", "index", "indexKnowledge"),
  orgAgentPublishMoveWorkflow: entry("control", "begin", "orgAgentPublishMove"),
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
  sessionStorageMaintenanceWorkflow: entry("control", "maintain", "maintainSessionStorage"),
  sessionTitleWorkflow: entry("turn", "reconcile", "reconcileSessionTitle"),
  siteAuthMaintenanceWorkflow: entry("control", "maintain", "maintainSiteAuth"),
  transientObjectDeletionWorkflow: entry("control", "delete", "deleteTransientObjects"),
  videoGenerationWorkflow: entry("turn", "reconcile", "reconcileVideoGeneration"),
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
