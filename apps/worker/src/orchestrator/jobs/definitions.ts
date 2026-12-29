import { SCHEDULED_TASK_START_MAX_DELAY_LIMIT_MS } from "@opengeni/contracts/values";
import { ORCHESTRATOR_STEP_POLICIES, type OrchestratorStepPolicyName } from "@opengeni/core";
import {
  done,
  failed,
  jobStepErrorFacts,
  next as nextStep,
  type JobStepContext,
  type JobStepDefinition,
  type JobStepFailure,
  type JobStepOutcome,
  type OrchestratorJobData,
  type OrchestratorWorkflowStart,
} from "@opengeni/orchestrator/jobs";
import { describeOrchestratorError, orchestratorLogMessage } from "@opengeni/orchestrator";
import {
  BACKGROUND_CREDENTIAL_RENEWAL_FAILURE_RETRY_MS,
  BACKGROUND_CREDENTIAL_RENEWAL_MAX_FAILURES,
  type BackgroundCommandCredentialsState,
  type BackgroundCommandCredentialsStep,
} from "../../background-command-credentials-contract";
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

/** The next step, with the Temporal options of the activity it calls. */
const next = (
  step: string,
  policy: OrchestratorStepPolicyName,
  options?: Parameters<typeof nextStep>[2],
): JobStepOutcome => nextStep(step, ORCHESTRATOR_STEP_POLICIES[policy], options);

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
  describe: (start: OrchestratorWorkflowStart) => Record<string, string>,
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
        context.log.warn(
          orchestratorLogMessage("Postgres orchestrator child start deferred to a later sweep", {
            workflowType: child.workflowType,
            ...describe(child),
            error: describeOrchestratorError(error),
          }),
        );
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
  "settleEndedRigVerifications",
] as const;

const SPEAKER_SCAN_INTERVAL_MS = 30_000;

/** The runtime reports only failures that end a run; a handled one is reported here. */
function warnStepFailed(context: JobStepContext, failure: JobStepFailure): void {
  context.log.warn(
    orchestratorLogMessage("Postgres orchestrator step failed; its workflow continues", {
      workflowType: context.data.workflowType,
      workflowId: context.data.workflowId,
      step: context.data.step,
      exhaustedBy: failure.exhaustedBy,
      error: jobStepErrorFacts(failure.error),
    }),
  );
}

type FileUploadSweepState = { index: number; error?: string };

/** The next sweep; after the last, the run's end: failed when any sweep failed. */
function nextFileUploadSweep(state: FileUploadSweepState): JobStepOutcome {
  const index = state.index + 1;
  if (index < FILE_UPLOAD_SWEEPS.length) {
    return next("sweep", "fileUploadSweep", { state: { ...state, index }, extraAttempts: 1 });
  }
  return state.error === undefined ? done() : failed(state.error);
}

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
  next("finish", "finishOrgAgentPublishMove", { state: { finish } });

/** A move that fails for good ends its operation as failed, then its run. */
const failMove: NonNullable<JobStepDefinition["onFailure"]> = (context, failure) => {
  warnStepFailed(context, failure);
  return next("finish", "finishOrgAgentPublishMove", {
    state: { finish: { status: "failed", remainingDeferred: 0 }, error: failure.message },
  });
};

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
  // workflows/background-command-credentials.ts: renew until the box runs no
  // background command; give up after a run of failed renewals.
  backgroundCommandCredentialsWorkflow: {
    renew: {
      activityType: "renewBackgroundCommandCredentials",
      run: async (context) => {
        const { renewal } = backgroundRenewalState(context);
        const step = (await context.activity("renewBackgroundCommandCredentials")(
          renewal,
        )) as BackgroundCommandCredentialsStep;
        if (step.action === "stop") return done();
        return next("renew", "renewBackgroundCommandCredentials", {
          delayMs: step.sleepMs,
          state: { renewal: step.state, failures: 0 } satisfies BackgroundRenewalState,
          extraAttempts: 1,
        });
      },
      onFailure: (context, failure) => {
        const { renewal, failures } = backgroundRenewalState(context);
        if (failures + 1 >= BACKGROUND_CREDENTIAL_RENEWAL_MAX_FAILURES) {
          context.log.warn(
            orchestratorLogMessage("background command credential renewal gave up", {
              sessionId: renewal.target.sessionId,
              error: jobStepErrorFacts(failure.error),
            }),
          );
          return done();
        }
        return next("renew", "renewBackgroundCommandCredentials", {
          delayMs: BACKGROUND_CREDENTIAL_RENEWAL_FAILURE_RETRY_MS,
          state: { renewal, failures: failures + 1 } satisfies BackgroundRenewalState,
          extraAttempts: 1,
        });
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
  // The sweeps are independent: one that fails does not stop the ones after it.
  fileUploadReaperWorkflow: {
    sweep: {
      activityType: "fileUploadSweep",
      run: async (context) => {
        const state: FileUploadSweepState = context.state ?? { index: 0 };
        await context.activity(FILE_UPLOAD_SWEEPS[state.index]!)();
        return nextFileUploadSweep(state);
      },
      onFailure: (context, failure) => {
        warnStepFailed(context, failure);
        const state: FileUploadSweepState = context.state ?? { index: 0 };
        return nextFileUploadSweep({ ...state, error: state.error ?? failure.message });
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
          extraAttempts: 1,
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
      onFailure: failMove,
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
            extraAttempts: 1,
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
          extraAttempts: 1,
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
      onFailure: failMove,
    },
    finish: {
      activityType: "finishOrgAgentPublishMove",
      run: async (context) => {
        await context.activity("finishOrgAgentPublishMove")({
          ...context.input,
          ...context.state.finish,
        });
        return context.state.error === undefined ? done() : failed(context.state.error);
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
        context.log.warn(
          orchestratorLogMessage("sandbox reaper maintenance deferred to a later sweep", {
            error: jobStepErrorFacts(failure.error),
          }),
        );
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
        context.log.warn(
          orchestratorLogMessage("sandbox idle checkpoint deferred to a later sweep", {
            workspaceId: String(target.workspaceId),
            sandboxGroupId: String(target.sandboxGroupId),
            leaseEpoch: String(target.leaseEpoch),
            error: jobStepErrorFacts(failure.error),
          }),
        );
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
      // Idle chats are archived even when the storage pass fails.
      onFailure: (context, failure) => {
        warnStepFailed(context, failure);
        return next("archive", "archiveIdleSessions", { state: { error: failure.message } });
      },
    },
    archive: {
      activityType: "archiveIdleSessions",
      run: async (context) => {
        await context.activity("archiveIdleSessions")();
        return next("answers", "storeCodeCallAnswers", { state: context.state });
      },
      onFailure: (context, failure) => {
        warnStepFailed(context, failure);
        return next("answers", "storeCodeCallAnswers", {
          state: { error: context.state?.error ?? failure.message },
        });
      },
    },
    answers: {
      activityType: "storeCodeCallAnswers",
      run: async (context) => {
        await context.activity("storeCodeCallAnswers")();
        return next("events", "storeTechnicalEvents", { state: context.state });
      },
      onFailure: (context, failure) => {
        warnStepFailed(context, failure);
        return next("events", "storeTechnicalEvents", {
          state: { error: context.state?.error ?? failure.message },
        });
      },
    },
    events: {
      activityType: "storeTechnicalEvents",
      run: async (context) => {
        await context.activity("storeTechnicalEvents")();
        return next("history", "storeOldModelHistory", { state: context.state });
      },
      onFailure: (context, failure) => {
        warnStepFailed(context, failure);
        return next("history", "storeOldModelHistory", {
          state: { error: context.state?.error ?? failure.message },
        });
      },
    },
    history: {
      activityType: "storeOldModelHistory",
      run: async (context) => {
        await context.activity("storeOldModelHistory")();
        return next("toolCalls", "storeOldToolCalls", { state: context.state });
      },
      onFailure: (context, failure) => {
        warnStepFailed(context, failure);
        return next("toolCalls", "storeOldToolCalls", {
          state: { error: context.state?.error ?? failure.message },
        });
      },
    },
    toolCalls: {
      activityType: "storeOldToolCalls",
      run: async (context) => {
        await context.activity("storeOldToolCalls")();
        return next("commandOutput", "storeOldCommandOutput", { state: context.state });
      },
      onFailure: (context, failure) => {
        warnStepFailed(context, failure);
        return next("commandOutput", "storeOldCommandOutput", {
          state: { error: context.state?.error ?? failure.message },
        });
      },
    },
    commandOutput: {
      activityType: "storeOldCommandOutput",
      run: async (context) => {
        const result = await context.activity("storeOldCommandOutput")();
        return context.state?.error === undefined ? done(result) : failed(context.state.error);
      },
    },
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
  knowledgeFileReadWorkflow: { read: single("readKnowledgeFile") },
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

type BackgroundRenewalState = { renewal: BackgroundCommandCredentialsState; failures: number };

/** The renewal state so far: the start input on the first step. */
function backgroundRenewalState(context: JobStepContext): BackgroundRenewalState {
  const state = context.state as Partial<BackgroundRenewalState> | null | undefined;
  return state?.renewal
    ? { renewal: state.renewal, failures: state.failures ?? 0 }
    : { renewal: context.input as BackgroundCommandCredentialsState, failures: 0 };
}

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
