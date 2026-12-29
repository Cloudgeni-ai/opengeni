/**
 * Temporal activity options of the background workflows the Postgres
 * orchestrator also runs as jobs (docs/postgres-orchestrator.md §2.3), by
 * step name. Both engines read these: the Temporal workflows in
 * apps/worker/src/workflows pass them to proxyActivities, and
 * ORCHESTRATOR_STEP_POLICIES (orchestrator-workflows.ts) converts them to
 * pg-boss units, so one edit changes both. Pure data, in milliseconds: the
 * Temporal workflow bundle imports this file.
 */

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** The activity options both engines support (Temporal's backoff coefficient is always 2). */
export type WorkflowActivityOptions = {
  readonly startToCloseTimeout: number;
  readonly heartbeatTimeout?: number;
  readonly retry?: {
    readonly initialInterval?: number;
    readonly backoffCoefficient?: 2;
    readonly maximumInterval?: number;
    readonly maximumAttempts?: number;
  };
};

/**
 * Knowledge indexing's timing contract, stated here once. All three are
 * counted from the moment the indexKnowledge activity starts:
 *
 *   pass budget (at most 4:00)  <  hard stop (4:30)  <  activity timeout (5:00)
 *
 * - Pass budget (`knowledgeIndexPassBudgetMs`, at most
 *   KNOWLEDGE_INDEX_PASS_BUDGET_LIMIT_MS): after it the pass starts no further
 *   round. A round that began before it may still be sending.
 * - Hard stop (KNOWLEDGE_INDEX_HARD_STOP_MS): after it the pass starts no
 *   embedding request, the request in flight is aborted, and the jobs the
 *   round had claimed but not started go back to the queue. The half minute
 *   between the largest budget and the hard stop is what a round in flight
 *   gets to finish in.
 * - Activity timeout (KNOWLEDGE_INDEX_ACTIVITY_TIMEOUT_MS, start-to-close): at
 *   it the engine may let the next pass start. The half minute before it is
 *   for the stopped pass to give its jobs back and return, so the pass has
 *   ended before another can begin.
 *
 * Config rejects a budget above the limit and the pass clamps one that
 * reaches it some other way; apps/worker/test/knowledge-indexing-timing.test.ts
 * pins config's bound and the activity options to these values.
 */
export const KNOWLEDGE_INDEX_ACTIVITY_TIMEOUT_MS = 5 * MINUTE;
export const KNOWLEDGE_INDEX_HARD_STOP_MS = KNOWLEDGE_INDEX_ACTIVITY_TIMEOUT_MS - 30 * SECOND;
export const KNOWLEDGE_INDEX_PASS_BUDGET_LIMIT_MS = KNOWLEDGE_INDEX_HARD_STOP_MS - 30 * SECOND;

/** The engine gives up a session turn whose worker sent no heartbeat for this long. */
export const TURN_ACTIVITY_HEARTBEAT_TIMEOUT_MS = 2 * MINUTE;

// The sandbox reaper's timing contract (apps/worker/src/sandbox-reaper-contract.ts re-exports it).
export const SANDBOX_REAPER_SCAN_ACTIVITY_TIMEOUT_MS = 5 * MINUTE;
export const SANDBOX_DRAIN_FAST_ACTIVITY_TIMEOUT_MS = 5 * MINUTE;
export const SANDBOX_DRAIN_EXTENDED_ACTIVITY_TIMEOUT_MS = 65 * MINUTE;
export const SANDBOX_REAPER_ACTIVITY_HEARTBEAT_TIMEOUT_MS = 20 * SECOND;

const once = { maximumAttempts: 1 } as const;

/** How often one indexing request may start reading its file (a file may be what kills the worker). */
export const DOCUMENT_INDEX_READ_ATTEMPTS = 3;

const shortBackoff = {
  initialInterval: SECOND,
  backoffCoefficient: 2,
  maximumInterval: 30 * SECOND,
} as const;
const untilSettled = {
  startToCloseTimeout: MINUTE,
  retry: { initialInterval: 5 * SECOND, backoffCoefficient: 2, maximumInterval: 5 * MINUTE },
} as const;
const sandboxSweep = (
  startToCloseTimeout: number,
  maximumAttempts?: number,
): WorkflowActivityOptions => ({
  startToCloseTimeout,
  heartbeatTimeout: SANDBOX_REAPER_ACTIVITY_HEARTBEAT_TIMEOUT_MS,
  retry: maximumAttempts === undefined ? shortBackoff : { ...shortBackoff, maximumAttempts },
});

export const WORKFLOW_ACTIVITY_OPTIONS = {
  // document-index.ts (workflows/activities.ts documentActivity)
  // The activity heartbeats while it reads, so a lost worker's document is read
  // again within minutes. The last attempt never reads: it ends the document as
  // failed, since only a failed document can be retried by a person.
  // The time holds the waits for other files and the longest reading the parser
  // allows (packages/documents/src/file-text.ts), so only the parser refuses a
  // file as too slow.
  indexDocument: {
    startToCloseTimeout: 40 * MINUTE,
    heartbeatTimeout: 2 * MINUTE,
    retry: {
      initialInterval: 30 * SECOND,
      backoffCoefficient: 2,
      maximumInterval: 5 * MINUTE,
      maximumAttempts: DOCUMENT_INDEX_READ_ATTEMPTS + 1,
    },
  },
  // knowledge-indexing.ts: the activity heartbeats while it runs, so a lost
  // worker does not hold the fixed-id execution, and every cadence tick, for
  // five minutes. The pass ends itself inside this timeout: see the timing
  // contract above (budget, hard stop, timeout). A round claimed before the
  // budget may still wait for the chunk cap, at most a minute per request,
  // and is cut at the hard stop.
  indexKnowledge: {
    startToCloseTimeout: KNOWLEDGE_INDEX_ACTIVITY_TIMEOUT_MS,
    heartbeatTimeout: MINUTE,
    retry: once,
  },
  // account-deletion.ts
  advanceAccountDeletion: {
    startToCloseTimeout: 90 * SECOND,
    retry: { initialInterval: 10 * SECOND, maximumInterval: 5 * MINUTE },
  },
  // site-auth-maintenance.ts (heartbeats as indexKnowledge does)
  maintainSiteAuth: { startToCloseTimeout: 5 * MINUTE, heartbeatTimeout: MINUTE, retry: once },
  // session-storage.ts; archiving keeps its own soft budget below its bound.
  maintainSessionStorage: {
    startToCloseTimeout: 15 * MINUTE,
    heartbeatTimeout: MINUTE,
    retry: once,
  },
  archiveIdleSessions: { startToCloseTimeout: 60 * MINUTE, heartbeatTimeout: MINUTE, retry: once },
  storeCodeCallAnswers: {
    startToCloseTimeout: 30 * MINUTE,
    heartbeatTimeout: MINUTE,
    retry: once,
  },
  storeTechnicalEvents: {
    startToCloseTimeout: 30 * MINUTE,
    heartbeatTimeout: MINUTE,
    retry: once,
  },
  storeOldModelHistory: {
    startToCloseTimeout: 30 * MINUTE,
    heartbeatTimeout: MINUTE,
    retry: once,
  },
  storeOldToolCalls: {
    startToCloseTimeout: 30 * MINUTE,
    heartbeatTimeout: MINUTE,
    retry: once,
  },
  storeOldCommandOutput: {
    startToCloseTimeout: 30 * MINUTE,
    heartbeatTimeout: MINUTE,
    retry: once,
  },
  // session-title.ts (turn queue)
  reconcileSessionTitle: {
    startToCloseTimeout: MINUTE,
    retry: { maximumAttempts: 3, initialInterval: SECOND, maximumInterval: 10 * SECOND },
  },
  // transient-object-deletion.ts
  deleteTransientObjects: {
    startToCloseTimeout: 2 * MINUTE,
    retry: {
      initialInterval: 30 * SECOND,
      backoffCoefficient: 2,
      maximumInterval: HOUR,
      maximumAttempts: 50,
    },
  },
  // rig-verification.ts
  verifyRig: { startToCloseTimeout: 15 * MINUTE, heartbeatTimeout: 10 * SECOND, retry: once },
  // knowledge-file-read.ts: as indexDocument, the attempt after the last read
  // only reports. The read ends itself 45 minutes after it was asked for.
  readKnowledgeFile: {
    startToCloseTimeout: 45 * MINUTE,
    heartbeatTimeout: 2 * MINUTE,
    retry: {
      initialInterval: 10 * SECOND,
      backoffCoefficient: 2,
      maximumInterval: MINUTE,
      maximumAttempts: 4,
    },
  },
  // video-generation.ts (workflows/activities.ts, turn queue)
  reconcileVideoGeneration: {
    startToCloseTimeout: 20 * MINUTE,
    retry: { ...shortBackoff, maximumAttempts: 3 },
  },
  // file-upload-reaper.ts: each sweep is one attempt of at most five minutes
  fileUploadSweep: { startToCloseTimeout: 5 * MINUTE, retry: once },
  // background-command-credentials.ts
  renewBackgroundCommandCredentials: {
    startToCloseTimeout: 5 * MINUTE,
    retry: { initialInterval: 5 * SECOND, maximumInterval: MINUTE, maximumAttempts: 3 },
  },
  // browser-deadline-checkpoint.ts
  listDueBrowserCheckpoints: { startToCloseTimeout: 5 * MINUTE, heartbeatTimeout: 20 * SECOND },
  checkpointBrowserBeforeDeadline: {
    startToCloseTimeout: 25 * MINUTE,
    heartbeatTimeout: 20 * SECOND,
    retry: { initialInterval: SECOND, maximumInterval: 30 * SECOND },
  },
  // workflow-wake.ts; maintenance heartbeats per pause timer and per title
  // fanout delivery, so a lost worker's attempt is retried within a minute.
  dispatchSessionWorkflowWakes: {
    startToCloseTimeout: 5 * MINUTE,
    heartbeatTimeout: 15 * SECOND,
    retry: { initialInterval: SECOND, maximumInterval: 30 * SECOND },
  },
  maintainSessionWorkflowWakes: {
    startToCloseTimeout: 5 * MINUTE,
    heartbeatTimeout: MINUTE,
    retry: { initialInterval: SECOND, maximumInterval: 30 * SECOND },
  },
  // scheduled-tasks.ts (workflows/activities.ts). Pacing is best effort: a
  // timeout just starts the run now. One occurrence's dispatch is bounded;
  // the next occurrence re-evaluates. The failure receipt retries until
  // Postgres is back and never re-dispatches.
  reserveScheduledTaskStartSlot: {
    startToCloseTimeout: 10 * SECOND,
    retry: { initialInterval: SECOND, maximumAttempts: 2 },
  },
  dispatchScheduledTaskRun: {
    startToCloseTimeout: 2 * MINUTE,
    retry: { ...shortBackoff, maximumAttempts: 5 },
  },
  recordScheduledTaskDispatchFailure: { startToCloseTimeout: 2 * MINUTE },
  // session-archive-request.ts and recordings.ts. Cancelled work takes a
  // moment to settle; after about two hours the maintenance pass, which
  // stores archived chats first, takes over. A failed restore leaves the chat
  // stored; the maintenance pass also finishes a restore given up on.
  stopArchivedSessionWork: {
    startToCloseTimeout: 2 * MINUTE,
    retry: { initialInterval: 5 * SECOND, backoffCoefficient: 2, maximumInterval: 2 * MINUTE },
  },
  storeArchivedSession: {
    startToCloseTimeout: 30 * MINUTE,
    retry: {
      initialInterval: 15 * SECOND,
      backoffCoefficient: 2,
      maximumInterval: 5 * MINUTE,
      maximumAttempts: 30,
    },
  },
  restoreArchivedSessions: {
    startToCloseTimeout: 30 * MINUTE,
    retry: {
      initialInterval: 15 * SECOND,
      backoffCoefficient: 2,
      maximumInterval: 5 * MINUTE,
      maximumAttempts: 20,
    },
  },
  // org-agent-publish-move.ts
  orgAgentPublishMove: {
    startToCloseTimeout: 10 * MINUTE,
    retry: {
      initialInterval: 5 * SECOND,
      backoffCoefficient: 2,
      maximumInterval: 2 * MINUTE,
      maximumAttempts: 10,
    },
  },
  // Nothing else ends the operation, so this outlasts any database outage.
  finishOrgAgentPublishMove: untilSettled,
  // recordings.ts. Starting a summary chat takes seconds and is keyed by the
  // version, so a retry never starts a second. A speaker scan is seconds of
  // CPU and missing one only leaves more for the final transcript. Encoding
  // an hour of mostly still pages takes seconds; a long busy one, minutes.
  transcribeRecordingVersion: {
    startToCloseTimeout: 12 * HOUR,
    heartbeatTimeout: 3 * MINUTE,
    retry: {
      initialInterval: 30 * SECOND,
      backoffCoefficient: 2,
      maximumInterval: 15 * MINUTE,
      maximumAttempts: 6,
    },
  },
  failRecordingTranscript: untilSettled,
  recordingMedia: {
    startToCloseTimeout: 10 * MINUTE,
    heartbeatTimeout: 2 * MINUTE,
    retry: {
      initialInterval: 30 * SECOND,
      backoffCoefficient: 2,
      maximumInterval: HOUR,
      maximumAttempts: 50,
    },
  },
  summarizeImportedRecording: {
    startToCloseTimeout: 5 * MINUTE,
    heartbeatTimeout: 2 * MINUTE,
    retry: {
      initialInterval: 10 * SECOND,
      backoffCoefficient: 2,
      maximumInterval: 5 * MINUTE,
      maximumAttempts: 5,
    },
  },
  scanRecordingSpeakers: {
    startToCloseTimeout: 20 * MINUTE,
    heartbeatTimeout: 2 * MINUTE,
    retry: {
      initialInterval: 30 * SECOND,
      backoffCoefficient: 2,
      maximumInterval: 5 * MINUTE,
      maximumAttempts: 3,
    },
  },
  browserRecordingVideo: {
    startToCloseTimeout: 30 * MINUTE,
    heartbeatTimeout: 10 * MINUTE,
    retry: {
      initialInterval: 10 * SECOND,
      backoffCoefficient: 2,
      maximumInterval: 5 * MINUTE,
      maximumAttempts: 6,
    },
  },
  failBrowserRecording: untilSettled,
  // sandbox-reaper.ts (each also on the lifecycle task queue). Inventory is
  // the admission edge for every per-box child, so a crash must not consume
  // the only scheduled sweep. Maintenance is ancillary: one attempt, the next
  // tick retries. The idle-checkpoint inventory and checkpoints are bounded
  // so the fixed-id sweep closes. Each drain retry is a new exact capture
  // attempt under one operation. The legacy reaper keeps its exact
  // pre-refactor ScheduleActivity command.
  prepareSandboxLeaseSweep: sandboxSweep(SANDBOX_REAPER_SCAN_ACTIVITY_TIMEOUT_MS),
  drainSandboxLeaseFast: sandboxSweep(SANDBOX_DRAIN_FAST_ACTIVITY_TIMEOUT_MS),
  drainSandboxLeaseExtended: sandboxSweep(SANDBOX_DRAIN_EXTENDED_ACTIVITY_TIMEOUT_MS),
  maintainSandboxLeaseSweep: {
    startToCloseTimeout: SANDBOX_REAPER_SCAN_ACTIVITY_TIMEOUT_MS,
    heartbeatTimeout: SANDBOX_REAPER_ACTIVITY_HEARTBEAT_TIMEOUT_MS,
    retry: once,
  },
  listIdleSandboxCheckpoints: sandboxSweep(SANDBOX_REAPER_SCAN_ACTIVITY_TIMEOUT_MS, 3),
  checkpointIdleSandboxLeaseFast: sandboxSweep(SANDBOX_DRAIN_FAST_ACTIVITY_TIMEOUT_MS, 3),
  checkpointIdleSandboxLeaseExtended: sandboxSweep(SANDBOX_DRAIN_EXTENDED_ACTIVITY_TIMEOUT_MS, 3),
  reapSandboxLeases: {
    startToCloseTimeout: SANDBOX_DRAIN_EXTENDED_ACTIVITY_TIMEOUT_MS,
    retry: once,
  },
} as const satisfies Record<string, WorkflowActivityOptions>;
export type WorkflowActivityName = keyof typeof WORKFLOW_ACTIVITY_OPTIONS;
