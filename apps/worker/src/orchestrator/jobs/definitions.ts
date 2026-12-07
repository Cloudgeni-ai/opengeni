import { ApplicationFailure, CancelledFailure } from "@temporalio/activity";
import { SCHEDULED_TASK_START_MAX_DELAY_LIMIT_MS } from "@opengeni/contracts/values";
import {
  ORCHESTRATOR_STEP_POLICIES,
  type OrchestratorJobData,
  type OrchestratorJobs,
  type OrchestratorStepPolicy,
  type OrchestratorStepPolicyName,
  type OrchestratorWorkflowStart,
} from "@opengeni/db/orchestrator-jobs";
import {
  SANDBOX_REAPER_MAINTENANCE_WORKFLOW_ID,
  sandboxDrainWorkflowId,
  sandboxIdleCheckpointWorkflowId,
} from "../../sandbox-reaper-contract";
import {
  DEFERRED_RETRY_INITIAL_MS,
  DEFERRED_RETRY_LIMIT_MS,
  DEFERRED_RETRY_MAX_MS,
} from "../../workflows/org-agent-publish-move-contract";
import {
  scheduledTaskDispatchInput,
  type ScheduledTaskFireWorkflowInput,
} from "../../workflows/scheduled-task-input";

/**
 * The Postgres orchestrator's job workflows (docs/postgres-orchestrator.md
 * §2.3): every workflow in apps/worker/src/workflows except the session
 * workflow, as a chain of steps. A step makes one activity call with that
 * activity's Temporal options (ORCHESTRATOR_STEP_POLICIES) and says what
 * comes next: another step, after an optional delay (Temporal `sleep`), or
 * the end of the workflow. Children are fire-and-forget starts, as every
 * ported workflow starts its children with ParentClosePolicy.ABANDON.
 */

// Activity functions are called exactly as the Temporal workflows call them.
// oxlint-disable-next-line typescript/no-explicit-any
type ActivityFunction = (...args: any[]) => Promise<any>;
export type JobActivities = Record<string, ActivityFunction | unknown>;

export type JobLogger = {
  info(message: string, attributes?: Record<string, unknown>): void;
  warn(message: string, attributes?: Record<string, unknown>): void;
};

/** Why a step's last attempt failed, in the terms the Temporal workflows use. */
export type JobStepFailure = {
  error: unknown;
  /** ApplicationFailure type, "worker_stopped" or "processing_failed" (recordings' failureCode). */
  code: string;
  message: string;
  /** What ended the retries; "attempts" is Temporal's MAXIMUM_ATTEMPTS_REACHED. */
  exhaustedBy: "attempts" | "non_retryable" | "worker_stopped" | "timeout";
};

export type JobStepOutcome =
  | {
      kind: "next";
      step: string;
      policy: OrchestratorStepPolicy;
      input?: unknown;
      state?: unknown;
      delayMs?: number;
      extraAttempts?: number;
    }
  | { kind: "done"; status: "completed" | "failed"; result?: unknown; error?: string };

export type JobStepContext = {
  data: OrchestratorJobData;
  // oxlint-disable-next-line typescript/no-explicit-any
  input: any;
  // oxlint-disable-next-line typescript/no-explicit-any
  state: any;
  attempt: number;
  activity(name: string): ActivityFunction;
  jobs: OrchestratorJobs;
  log: JobLogger;
  nowMs(): number;
};

export type JobStepDefinition = {
  /** The activity the step calls, for the activity Context's identity. */
  activityType: string;
  run(context: JobStepContext): Promise<JobStepOutcome>;
  /** Runs instead of failing the workflow once the step's attempts are exhausted. */
  onFailure?(
    context: JobStepContext,
    failure: JobStepFailure,
  ): Promise<JobStepOutcome> | JobStepOutcome;
};

export const next = (
  step: string,
  policy: OrchestratorStepPolicyName | OrchestratorStepPolicy,
  options: { state?: unknown; input?: unknown; delayMs?: number; extraAttempts?: number } = {},
): JobStepOutcome => ({
  kind: "next",
  step,
  policy: typeof policy === "string" ? ORCHESTRATOR_STEP_POLICIES[policy] : policy,
  ...(options.state !== undefined ? { state: options.state } : {}),
  ...(options.input !== undefined ? { input: options.input } : {}),
  ...(options.delayMs !== undefined && options.delayMs > 0 ? { delayMs: options.delayMs } : {}),
  ...(options.extraAttempts ? { extraAttempts: options.extraAttempts } : {}),
});

export const done = (result?: unknown): JobStepOutcome => ({
  kind: "done",
  status: "completed",
  ...(result !== undefined ? { result } : {}),
});

export const failed = (error: string): JobStepOutcome => ({
  kind: "done",
  status: "failed",
  error,
});

const WORKER_STOPPED_MESSAGE =
  "the worker stopped mid-attempt every time (most often for lack of memory)";

/** recordings.ts failureCode/failureMessage for a job step's failure. */
export function jobStepFailure(
  error: unknown,
  exhaustedBy: JobStepFailure["exhaustedBy"],
): JobStepFailure {
  if (exhaustedBy === "worker_stopped") {
    return { error, code: "worker_stopped", message: WORKER_STOPPED_MESSAGE, exhaustedBy };
  }
  const code =
    error instanceof ApplicationFailure && error.type
      ? error.type.slice(0, 128)
      : "processing_failed";
  const message = error instanceof Error && error.message ? error.message : "processing failed";
  return { error, code, message, exhaustedBy };
}

export function nonRetryableJobError(error: unknown): boolean {
  return error instanceof ApplicationFailure && error.nonRetryable === true;
}

export function cancelledJobError(error: unknown): error is CancelledFailure {
  return error instanceof CancelledFailure;
}

/** A step that calls one activity and ends the workflow with its result. */
function single(
  activityType: string,
  args: (context: JobStepContext) => unknown[] = (c) => (c.input == null ? [] : [c.input]),
): JobStepDefinition {
  return {
    activityType,
    run: async (context) => done(await context.activity(activityType)(...args(context))),
  };
}

/** Start children the way `startChild(..., ABANDON)` does: an already running child is fine. */
async function startChildren(
  context: JobStepContext,
  children: OrchestratorWorkflowStart[],
  describe: (start: OrchestratorWorkflowStart) => Record<string, unknown>,
): Promise<Array<"started" | "already_running" | "failed">> {
  return await Promise.all(
    children.map(async (child) => {
      try {
        const result = await context.jobs.startWorkflow({
          idReusePolicy: "ALLOW_DUPLICATE",
          ...child,
        });
        return result === "started" ? ("started" as const) : ("already_running" as const);
      } catch (error) {
        context.log.warn("Postgres orchestrator child start deferred to a later sweep", {
          workflowType: child.workflowType,
          ...describe(child),
          error: error instanceof Error ? error.message : String(error),
        });
        return "failed" as const;
      }
    }),
  );
}

const FILE_UPLOAD_SWEEPS = [
  "reapExpiredFileUploads",
  "maintainRetainedScreenshots",
  "maintainBrowserStateArtifacts",
  "recoverVideoGenerationWorkflows",
  "recoverSessionTitleWorkflows",
  "recoverRecordingWorkflows",
  "applyRecordingRetention",
  "reconcileRecentModelCallFacts",
  "recordRecentTurnTimingProfiles",
  "sweepUnusedNangoConnections",
] as const;

const SPEAKER_SCAN_INTERVAL_MS = 30_000;

type RecordingInput = {
  accountId: string;
  workspaceId: string;
  recordingId: string;
  ownerSubjectId: string;
  versionId?: string;
};

function recordingOwner(input: RecordingInput) {
  return {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    recordingId: input.recordingId,
    ownerSubjectId: input.ownerSubjectId,
  };
}

function afterTranscript(expireAfterMilliseconds: number | undefined): JobStepOutcome {
  return expireAfterMilliseconds === undefined
    ? done()
    : next("expire", "recordingMedia", { delayMs: Math.max(0, expireAfterMilliseconds) });
}

type PublishMoveState = {
  toVersion: unknown;
  startedAt: number;
  delayMs: number;
  deferred: number;
  cursor: unknown;
  superseded: boolean;
};

const finishMove = (finish: Record<string, unknown>) =>
  next("finish", "orgAgentPublishMove", { state: { finish } });

const isScheduledFire = (input: ScheduledTaskFireWorkflowInput) =>
  input.triggerType === "scheduled" || input.triggerType === "event";

export const JOB_WORKFLOW_DEFINITIONS: Record<string, Record<string, JobStepDefinition>> = {
  accountDeletionWorkflow: {
    advance: {
      activityType: "advanceAccountDeletion",
      run: async (context) => {
        const result = await context.activity("advanceAccountDeletion")(context.input);
        if (result.done) return done();
        return next("advance", "advanceAccountDeletion", { delayMs: result.waitMs });
      },
    },
  },
  browserDeadlineCheckpointSweepWorkflow: {
    list: {
      activityType: "listDueBrowserCheckpoints",
      run: async (context) => {
        const targets = (await context.activity("listDueBrowserCheckpoints")()) as Array<{
          browserSessionId: string;
          leaseEpoch: number | string;
          controllerGeneration: number | string;
        }>;
        await startChildren(
          context,
          targets.map((target) => ({
            workflowType: "browserDeadlineCheckpointWorkflow",
            workflowId: `browser-deadline:${target.browserSessionId}:${target.leaseEpoch}:${target.controllerGeneration}`,
            input: target,
          })),
          (child) => ({
            browserSessionId: (child.input as { browserSessionId: string }).browserSessionId,
          }),
        );
        return done();
      },
    },
  },
  browserDeadlineCheckpointWorkflow: { checkpoint: single("checkpointBrowserBeforeDeadline") },
  documentIndexWorkflow: { index: single("indexDocument") },
  fileUploadReaperWorkflow: {
    sweep: {
      activityType: "fileUploadSweep",
      run: async (context) => {
        const index: number = context.state?.index ?? 0;
        await context.activity(FILE_UPLOAD_SWEEPS[index]!)();
        return index + 1 < FILE_UPLOAD_SWEEPS.length
          ? next("sweep", "fileUploadSweep", { state: { index: index + 1 } })
          : done();
      },
    },
  },
  knowledgeIndexingWorkflow: { index: single("indexKnowledge", () => []) },
  orgAgentPublishMoveWorkflow: {
    begin: {
      activityType: "beginOrgAgentPublishMove",
      run: async (context) => {
        const start = await context.activity("beginOrgAgentPublishMove")(context.input);
        if (!start.proceed) return done();
        if (!start.moveRunningChats)
          return finishMove({ status: "succeeded", remainingDeferred: 0 });
        return next("batch", "orgAgentPublishMove", {
          state: {
            toVersion: start.toVersion,
            startedAt: context.nowMs(),
            delayMs: DEFERRED_RETRY_INITIAL_MS,
            deferred: 0,
            cursor: { workspaceIndex: 0, afterSessionId: null },
            superseded: false,
          } satisfies PublishMoveState,
        });
      },
    },
    batch: {
      activityType: "moveOrgAgentChatsBatch",
      run: async (context) => {
        const state = context.state as PublishMoveState;
        const batch = await context.activity("moveOrgAgentChatsBatch")({
          ...context.input,
          toVersion: state.toVersion,
          cursor: state.cursor,
        });
        const deferred = state.deferred + batch.deferred;
        const superseded = state.superseded || Boolean(batch.superseded);
        if (!batch.done) {
          return next("batch", "orgAgentPublishMove", {
            state: { ...state, deferred, superseded, cursor: batch.cursor },
          });
        }
        if (superseded) {
          return finishMove({
            status: "succeeded",
            remainingDeferred: 0,
            failureReason: "superseded",
          });
        }
        if (deferred === 0) return finishMove({ status: "succeeded", remainingDeferred: 0 });
        if (context.nowMs() - state.startedAt + state.delayMs > DEFERRED_RETRY_LIMIT_MS) {
          return finishMove({ status: "failed", remainingDeferred: deferred });
        }
        return next("batch", "orgAgentPublishMove", {
          delayMs: state.delayMs,
          state: {
            ...state,
            deferred: 0,
            superseded: false,
            cursor: { workspaceIndex: 0, afterSessionId: null },
            delayMs: Math.min(state.delayMs * 2, DEFERRED_RETRY_MAX_MS),
          },
        });
      },
    },
    finish: {
      activityType: "finishOrgAgentPublishMove",
      run: async (context) => {
        await context.activity("finishOrgAgentPublishMove")({
          ...context.input,
          ...context.state.finish,
        });
        return done();
      },
    },
  },
  recordingTranscriptWorkflow: {
    transcribe: {
      activityType: "transcribeRecordingVersion",
      run: async (context) => {
        const job = { ...context.input, processingOwner: context.input.versionId };
        const result = await context.activity("transcribeRecordingVersion")(job);
        return afterTranscript(result?.expireAfterMilliseconds);
      },
      onFailure: (_context, failure) =>
        next("settle", "failRecordingTranscript", {
          state: { errorCode: failure.code, errorMessage: failure.message },
        }),
    },
    settle: {
      activityType: "failRecordingTranscript",
      run: async (context) => {
        const settled = await context.activity("failRecordingTranscript")({
          ...context.input,
          processingOwner: context.input.versionId,
          errorCode: context.state.errorCode,
          errorMessage: context.state.errorMessage,
        });
        return afterTranscript(settled?.expireAfterMilliseconds);
      },
    },
    expire: {
      activityType: "expireDictation",
      run: async (context) => {
        await context.activity("expireDictation")(recordingOwner(context.input));
        return done();
      },
    },
  },
  recordingImportedSummaryWorkflow: { summarize: single("summarizeImportedRecording") },
  browserRecordingVideoWorkflow: {
    create: {
      activityType: "createBrowserRecordingFromBundle",
      run: async (context) => {
        await context.activity("createBrowserRecordingFromBundle")(context.input);
        return next("encode", "browserRecordingVideo", { extraAttempts: 1 });
      },
    },
    encode: {
      activityType: "encodeBrowserRecordingVideo",
      run: async (context) => {
        await context.activity("encodeBrowserRecordingVideo")(context.input);
        return done();
      },
      onFailure: (_context, failure) =>
        next("settle", "failBrowserRecording", {
          state: { errorCode: failure.code, errorMessage: failure.message },
        }),
    },
    settle: {
      activityType: "failBrowserRecording",
      run: async (context) => {
        await context.activity("failBrowserRecording")({
          ...context.input,
          errorCode: context.state.errorCode,
          errorMessage: context.state.errorMessage,
        });
        return done();
      },
    },
  },
  recordingDeletionWorkflow: {
    archive: {
      activityType: "archiveDeletedMeetingSummaries",
      run: async (context) => {
        const archived = (await context.activity("archiveDeletedMeetingSummaries")(
          context.input,
        )) as unknown[];
        return archived.length > 0
          ? next("stop", "stopArchivedSessionWork", { state: { archived, index: 0 } })
          : next("delete", "recordingMedia");
      },
    },
    stop: {
      activityType: "stopArchivedSessionWork",
      run: async (context) => {
        const { archived, index } = context.state as { archived: unknown[]; index: number };
        await context.activity("stopArchivedSessionWork")(archived[index]);
        return index + 1 < archived.length
          ? next("stop", "stopArchivedSessionWork", { state: { archived, index: index + 1 } })
          : next("delete", "recordingMedia");
      },
    },
    delete: {
      activityType: "deleteRecordingMedia",
      run: async (context) => {
        await context.activity("deleteRecordingMedia")(context.input);
        return done();
      },
    },
  },
  recordingSpeakerScanWorkflow: {
    scan: {
      activityType: "scanRecordingSpeakers",
      run: async (context) => {
        const { again } = await context.activity("scanRecordingSpeakers")(context.input);
        return again ? nextSpeakerScan() : done();
      },
      // Temporal: a failed scan counts as "scan again".
      onFailure: () => nextSpeakerScan(),
    },
  },
  rigVerificationWorkflow: {
    verify: {
      activityType: "verifyRig",
      run: async (context) => {
        const input = context.input as {
          workspaceId: string;
          changeId?: string;
          versionId?: string;
        };
        if (input.changeId) {
          await context.activity("verifyRigChange")({
            workspaceId: input.workspaceId,
            changeId: input.changeId,
          });
        } else if (input.versionId) {
          await context.activity("verifyRigVersion")({
            workspaceId: input.workspaceId,
            versionId: input.versionId,
          });
        }
        return done();
      },
    },
  },
  sandboxReaperWorkflowV2: {
    prepare: {
      activityType: "prepareSandboxLeaseSweep",
      run: async (context) => {
        const plan = await context.activity("prepareSandboxLeaseSweep")();
        return next("spawn", "orchestrate", { state: { plan } });
      },
    },
    spawn: {
      activityType: "startSandboxDrains",
      run: async (context) => {
        const plan = context.state.plan as {
          drainable: Array<Parameters<typeof sandboxDrainWorkflowId>[0]>;
          timeoutClass: "fast" | "extended";
          snapshotTimeoutMs: number;
          captureTimeoutMs: number;
          rotationsRequested: number;
        };
        const starts = await startChildren(
          context,
          plan.drainable.map((target) => ({
            workflowType: "sandboxDrainWorkflow",
            workflowId: sandboxDrainWorkflowId(target),
            input: {
              target,
              timeoutClass: plan.timeoutClass,
              snapshotTimeoutMs: plan.snapshotTimeoutMs,
              captureTimeoutMs: plan.captureTimeoutMs,
            },
            policy:
              ORCHESTRATOR_STEP_POLICIES[
                plan.timeoutClass === "fast" ? "drainSandboxLeaseFast" : "drainSandboxLeaseExtended"
              ],
          })),
          (child) => ({ workflowId: child.workflowId }),
        );
        await startChildren(
          context,
          [
            {
              workflowType: "sandboxReaperMaintenanceWorkflow",
              workflowId: SANDBOX_REAPER_MAINTENANCE_WORKFLOW_ID,
              input: {
                examined: plan.drainable.length,
                started: starts.filter((outcome) => outcome === "started").length,
                alreadyRunning: starts.filter((outcome) => outcome === "already_running").length,
                startFailed: starts.filter((outcome) => outcome === "failed").length,
                rotationsRequested: plan.rotationsRequested,
              },
            },
          ],
          () => ({}),
        );
        return done();
      },
    },
  },
  sandboxDrainWorkflow: {
    drain: {
      activityType: "drainSandboxLease",
      run: async (context) => {
        await context.activity("drainSandboxLease")({
          ...context.input,
          // Temporal: uuid4() once per run. The run id is `pg:<uuid>`.
          operationId: context.data.runId.replace(/^pg:/, ""),
        });
        return done();
      },
    },
  },
  sandboxReaperMaintenanceWorkflow: {
    maintain: {
      activityType: "maintainSandboxLeaseSweep",
      run: async (context) => {
        await context.activity("maintainSandboxLeaseSweep")(context.input);
        return done();
      },
      onFailure: (context, failure) => {
        context.log.warn("sandbox reaper maintenance deferred to a later sweep", {
          error: failure.message,
        });
        return done();
      },
    },
  },
  sandboxIdleCheckpointSweepWorkflow: {
    list: {
      activityType: "listIdleSandboxCheckpoints",
      run: async (context) => {
        const { targets, timeoutClass } = (await context.activity(
          "listIdleSandboxCheckpoints",
        )()) as {
          targets: Array<Parameters<typeof sandboxIdleCheckpointWorkflowId>[0]>;
          timeoutClass: "fast" | "extended";
        };
        await startChildren(
          context,
          targets.map((target) => ({
            workflowType: "sandboxIdleCheckpointWorkflow",
            workflowId: sandboxIdleCheckpointWorkflowId(target),
            input: { target, timeoutClass },
            policy:
              ORCHESTRATOR_STEP_POLICIES[
                timeoutClass === "fast"
                  ? "checkpointIdleSandboxLeaseFast"
                  : "checkpointIdleSandboxLeaseExtended"
              ],
          })),
          (child) => ({ workflowId: child.workflowId }),
        );
        return done();
      },
    },
  },
  sandboxIdleCheckpointWorkflow: {
    checkpoint: {
      activityType: "checkpointIdleSandboxLease",
      run: async (context) => {
        await context.activity("checkpointIdleSandboxLease")(context.input);
        return done();
      },
      onFailure: (context, failure) => {
        const target = (context.input as { target?: Record<string, unknown> }).target ?? {};
        context.log.warn("sandbox idle checkpoint deferred to a later sweep", {
          workspaceId: target.workspaceId,
          sandboxGroupId: target.sandboxGroupId,
          leaseEpoch: target.leaseEpoch,
          error: failure.message,
        });
        return done();
      },
    },
  },
  sandboxReaperWorkflow: { reap: single("reapSandboxLeases", () => []) },
  scheduledTaskFireWorkflow: {
    reserve: {
      activityType: "reserveScheduledTaskStartSlot",
      run: async (context) => {
        const input = context.input as ScheduledTaskFireWorkflowInput;
        const dispatch = next("dispatch", "dispatchScheduledTaskRun", {
          extraAttempts: isScheduledFire(input) ? 1 : 0,
        });
        // Clock schedules are paced per organization; event and manual starts are not.
        if (input.triggerType !== "scheduled") return dispatch;
        const { delayMs } = await context.activity("reserveScheduledTaskStartSlot")({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          taskId: input.taskId,
        });
        return {
          ...dispatch,
          delayMs: Math.min(Math.max(0, delayMs ?? 0), SCHEDULED_TASK_START_MAX_DELAY_LIMIT_MS),
        };
      },
      // A failed reservation starts at once, as the Temporal workflow does.
      onFailure: (context) =>
        next("dispatch", "dispatchScheduledTaskRun", {
          extraAttempts: isScheduledFire(context.input as ScheduledTaskFireWorkflowInput) ? 1 : 0,
        }),
    },
    dispatch: {
      activityType: "dispatchScheduledTaskRun",
      run: async (context) => {
        await context.activity("dispatchScheduledTaskRun")(
          scheduledTaskDispatchInput(
            context.input as ScheduledTaskFireWorkflowInput,
            context.data.workflowId,
          ),
        );
        return done();
      },
      onFailure: (context, failure) =>
        isScheduledFire(context.input as ScheduledTaskFireWorkflowInput) &&
        failure.exhaustedBy !== "non_retryable"
          ? next("record", "recordScheduledTaskDispatchFailure", {
              state: { error: failure.message },
            })
          : failed(failure.message),
    },
    record: {
      activityType: "recordScheduledTaskDispatchFailure",
      run: async (context) => {
        await context.activity("recordScheduledTaskDispatchFailure")(
          scheduledTaskDispatchInput(
            context.input as ScheduledTaskFireWorkflowInput,
            context.data.workflowId,
          ),
        );
        return failed(String(context.state?.error ?? "dispatch failed"));
      },
    },
  },
  sessionArchiveRequestWorkflow: {
    stop: {
      activityType: "stopArchivedSessionWork",
      run: async (context) => {
        const { pending } = await context.activity("stopArchivedSessionWork")(context.input);
        return pending ? next("store", "storeArchivedSession", { extraAttempts: 1 }) : done();
      },
    },
    store: {
      activityType: "storeArchivedSession",
      run: async (context) => {
        await context.activity("storeArchivedSession")(context.input);
        return done();
      },
      // Temporal: a store that keeps failing leaves the session archived in place.
      onFailure: () => done(),
    },
  },
  sessionArchiveRestoreWorkflow: { restore: single("restoreArchivedSessions") },
  sessionStorageMaintenanceWorkflow: {
    maintain: {
      activityType: "maintainSessionStorage",
      run: async (context) => {
        await context.activity("maintainSessionStorage")();
        return next("archive", "archiveIdleSessions");
      },
    },
    archive: single("archiveIdleSessions", () => []),
  },
  sessionTitleWorkflow: {
    reconcile: {
      activityType: "reconcileSessionTitleOperation",
      run: async (context) => {
        const result = await context.activity("reconcileSessionTitleOperation")({
          accountId: context.input.accountId,
          workspaceId: context.input.workspaceId,
          operationId: context.input.operationId,
        });
        return result.action === "terminal"
          ? done()
          : next("reconcile", "reconcileSessionTitle", { delayMs: result.delayMs });
      },
    },
  },
  siteAuthMaintenanceWorkflow: { maintain: single("maintainSiteAuthConnections", () => []) },
  transientObjectDeletionWorkflow: { delete: single("deleteTransientObjects") },
  videoGenerationWorkflow: {
    reconcile: {
      activityType: "reconcileVideoGenerationOperation",
      run: async (context) => {
        const result = await context.activity("reconcileVideoGenerationOperation")({
          accountId: context.input.accountId,
          workspaceId: context.input.workspaceId,
          operationId: context.input.operationId,
        });
        return result.action === "terminal"
          ? done()
          : next("reconcile", "reconcileVideoGeneration", { delayMs: result.delayMs });
      },
    },
  },
  sessionWorkflowWakeDispatcherWorkflow: {
    // Requests that arrive while a run is active queue another run
    // (OrchestratorJobs.signalWithStart), so one dispatch per run suffices.
    dispatch: single("dispatchSessionWorkflowWakes", () => []),
  },
  sessionWorkflowWakeMaintenanceWorkflow: {
    maintain: {
      activityType: "maintainSessionWorkflowWakes",
      run: async (context) => {
        await context.activity("maintainSessionWorkflowWakes")();
        return next("dispatch", "dispatchSessionWorkflowWakes");
      },
    },
    dispatch: single("dispatchSessionWorkflowWakes", () => []),
  },
};

function nextSpeakerScan(): JobStepOutcome {
  return next("scan", "scanRecordingSpeakers", {
    delayMs: SPEAKER_SCAN_INTERVAL_MS,
    extraAttempts: 1,
  });
}

export function jobStepDefinition(data: OrchestratorJobData): JobStepDefinition | undefined {
  return JOB_WORKFLOW_DEFINITIONS[data.workflowType]?.[data.step];
}

/** Workflow types the job runtime executes (session workflows are the coordinator's). */
export const JOB_WORKFLOW_TYPES = Object.keys(JOB_WORKFLOW_DEFINITIONS);
