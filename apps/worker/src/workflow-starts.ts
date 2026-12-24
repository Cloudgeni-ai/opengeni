import type { Settings } from "@opengeni/config";
import {
  OrchestratorWorkspaceStartsNotReadyError,
  orchestratorStartWorkspaceId,
} from "@opengeni/orchestrator";
import { type WorkflowClient, WorkflowExecutionAlreadyStartedError } from "@temporalio/client";
import { rigProviderImageRefreshWorkflowId } from "./activities/rig-provider-image-refresh";
import type {
  StartBackgroundCommandCredentialRenewal,
  StartRecordingWorkflow,
  StartDocumentIndexRound,
  StartRigProviderImageRefresh,
  StartSandboxReaperWorkflow,
  StartSessionTitleWorkflow,
  StartVideoGenerationWorkflow,
} from "./activities/types";
import {
  backgroundCommandCredentialsTaskQueue,
  backgroundCommandCredentialsWorkflowId,
} from "./background-command-credentials-contract";
import {
  BROWSER_DEADLINE_CHECKPOINT_SWEEP_ID,
  browserDeadlineCheckpointTaskQueue,
} from "./browser-deadline-checkpoint-contract";
import {
  SANDBOX_IDLE_CHECKPOINT_SWEEP_WORKFLOW_ID,
  SANDBOX_REAPER_V2_WORKFLOW_ID,
  sandboxLifecycleTaskQueue,
} from "./sandbox-reaper-contract";

/** The `client.workflow` methods the worker's non-session starts use. */
export type WorkerWorkflowStarter = Pick<WorkflowClient, "start">;

export type WorkerWorkflowStarts = ReturnType<typeof createWorkerWorkflowStarts>;

/**
 * The worker's starts of work that belongs to one workspace. Every start but
 * the box-wide sandbox reaper; its input names the workspace
 * (orchestratorStartWorkspaceId).
 */
export const WORKSPACE_SCOPED_WORKER_STARTS = [
  "startVideoGenerationWorkflow",
  "startSessionTitleWorkflow",
  "startRecordingWorkflow",
  "startRigProviderImageRefresh",
  "startDocumentIndexRound",
  "startBackgroundCommandCredentialRenewal",
] as const satisfies ReadonlyArray<keyof WorkerWorkflowStarts>;

type WorkspaceScopedWorkerStarts = Pick<
  WorkerWorkflowStarts,
  (typeof WORKSPACE_SCOPED_WORKER_STARTS)[number]
>;

/**
 * Workspace-scoped starts whose workflow id belongs to one turn attempt
 * (`background-command-credentials:<session>:<attempt>`): only that attempt's
 * finalization starts it, so a start of it is never held. While this process
 * does not route the starts of a workspace it holds, it starts on Temporal
 * through `checked` (workspaceRoutedWorkerStarts), which first looks its id
 * up on the Postgres engine and refuses it as its policy would on one engine
 * (ALLOW_DUPLICATE_FAILED_ONLY: a run there still open or completed), so a
 * retry of the attempt's finalization never starts it beside the run an
 * earlier try started there during a move. A routed start looks it up on
 * Temporal the same way (workspaceRoutedWorkflowStart).
 */
export const ATTEMPT_SCOPED_WORKER_STARTS: ReadonlySet<keyof WorkspaceScopedWorkerStarts> = new Set(
  ["startBackgroundCommandCredentialRenewal"],
);

/**
 * With a Temporal primary (docs/postgres-orchestrator.md §3.1): each
 * workspace-scoped start goes through `workspaceStarts()` (the starts routed
 * by workspace) while the Postgres engine runs, else through `temporal`. A
 * start Temporal lacks stays absent. While `workspaceStarts()` is not set
 * yet, a start whose workspace `pending` names fails with
 * OrchestratorWorkspaceStartsNotReadyError instead of going to `temporal`
 * (the engine is not running, or its job starts are still opening in place),
 * except an ATTEMPT_SCOPED_WORKER_STARTS start, which goes to `checked` (the
 * Temporal starts that look every id up on the Postgres engine first; without
 * it, it is refused too).
 */
export function workspaceRoutedWorkerStarts(
  temporal: Partial<WorkspaceScopedWorkerStarts>,
  workspaceStarts: () => WorkspaceScopedWorkerStarts | undefined,
  pending?: (workspaceId: string) => boolean,
  checked?: Partial<WorkspaceScopedWorkerStarts>,
): Partial<WorkspaceScopedWorkerStarts> {
  const routed: Partial<Record<keyof WorkspaceScopedWorkerStarts, unknown>> = {};
  for (const name of WORKSPACE_SCOPED_WORKER_STARTS) {
    const temporalStart = temporal[name] as ((input: unknown) => Promise<unknown>) | undefined;
    if (!temporalStart) continue;
    routed[name] = async (input: unknown) => {
      const starts = workspaceStarts();
      if (starts) return await (starts[name] as (input: unknown) => Promise<unknown>)(input);
      const workspaceId = orchestratorStartWorkspaceId(input);
      if (workspaceId && pending?.(workspaceId)) {
        const checkedStart = ATTEMPT_SCOPED_WORKER_STARTS.has(name)
          ? (checked?.[name] as ((input: unknown) => Promise<unknown>) | undefined)
          : undefined;
        if (!checkedStart) throw new OrchestratorWorkspaceStartsNotReadyError(name, workspaceId);
        return await checkedStart(input);
      }
      return await temporalStart(input);
    };
  }
  return routed as Partial<WorkspaceScopedWorkerStarts>;
}

/**
 * The worker's non-session workflow starts. `workflow` is the Temporal
 * client's `workflow` or the Postgres orchestrator's Temporal-shaped job
 * starter (docs/postgres-orchestrator.md §2.3), which throws the same
 * WorkflowExecutionAlreadyStartedError for a running workflow id.
 */
export function createWorkerWorkflowStarts(
  settings: Pick<Settings, "temporalTaskQueue">,
  workflow: WorkerWorkflowStarter,
): {
  startSandboxReaperWorkflow: StartSandboxReaperWorkflow;
  startVideoGenerationWorkflow: StartVideoGenerationWorkflow;
  startSessionTitleWorkflow: StartSessionTitleWorkflow;
  startRecordingWorkflow: StartRecordingWorkflow;
  startRigProviderImageRefresh: StartRigProviderImageRefresh;
  startDocumentIndexRound: StartDocumentIndexRound;
  startBackgroundCommandCredentialRenewal: StartBackgroundCommandCredentialRenewal;
} {
  // A start that finds the workflow id running reports "already_running".
  const startOnce = async (start: Promise<unknown>): Promise<"started" | "already_running"> => {
    try {
      await start;
      return "started";
    } catch (error) {
      if (error instanceof WorkflowExecutionAlreadyStartedError) return "already_running";
      throw error;
    }
  };
  return {
    startSandboxReaperWorkflow: async () => {
      // Same backend tick, no additional schedule. A bounded independent
      // inventory cannot prevent the existing per-box drain from starting.
      const starts = await Promise.allSettled([
        workflow.start("sandboxReaperWorkflowV2", {
          taskQueue: sandboxLifecycleTaskQueue(settings.temporalTaskQueue),
          workflowId: SANDBOX_REAPER_V2_WORKFLOW_ID,
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [],
        }),
        workflow.start("browserDeadlineCheckpointSweepWorkflow", {
          taskQueue: browserDeadlineCheckpointTaskQueue(settings.temporalTaskQueue),
          workflowId: BROWSER_DEADLINE_CHECKPOINT_SWEEP_ID,
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [],
        }),
        // Its own workflow type, so the drain workflow's history is unchanged.
        workflow.start("sandboxIdleCheckpointSweepWorkflow", {
          taskQueue: sandboxLifecycleTaskQueue(settings.temporalTaskQueue),
          workflowId: SANDBOX_IDLE_CHECKPOINT_SWEEP_WORKFLOW_ID,
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [],
        }),
      ]);
      for (const start of starts) {
        if (
          start.status === "rejected" &&
          !(start.reason instanceof WorkflowExecutionAlreadyStartedError)
        ) {
          // The other start already settled. Retry the router without losing
          // ordinary draining or silently omitting the checkpoint sweep.
          throw start.reason;
        }
      }
      return starts[0].status === "fulfilled" ? "started" : "already_running";
    },
    startSessionTitleWorkflow: async ({ accountId, workspaceId, operationId }) => {
      return await startOnce(
        workflow.start("sessionTitleWorkflow", {
          taskQueue: settings.temporalTaskQueue,
          workflowId: `session-title:${operationId}`,
          workflowIdReusePolicy: "ALLOW_DUPLICATE_FAILED_ONLY",
          args: [
            { accountId, workspaceId, operationId, baseTaskQueue: settings.temporalTaskQueue },
          ],
        }),
      );
    },
    startRecordingWorkflow: async (work) => {
      const transcript = work.kind === "transcript" && work.versionId !== null;
      return await startOnce(
        workflow.start(transcript ? "recordingTranscriptWorkflow" : "recordingDeletionWorkflow", {
          taskQueue: settings.temporalTaskQueue,
          workflowId: transcript
            ? `recording-transcript:${work.versionId}`
            : `recording-deletion:${work.recordingId}`,
          workflowIdReusePolicy: "ALLOW_DUPLICATE_FAILED_ONLY",
          args: [
            {
              accountId: work.accountId,
              workspaceId: work.workspaceId,
              recordingId: work.recordingId,
              ownerSubjectId: work.ownerSubjectId,
              ...(transcript ? { versionId: work.versionId } : {}),
            },
          ],
        }),
      );
    },
    startVideoGenerationWorkflow: async ({ accountId, workspaceId, operationId }) => {
      return await startOnce(
        workflow.start("videoGenerationWorkflow", {
          taskQueue: settings.temporalTaskQueue,
          workflowId: `video-generation:${operationId}`,
          // Reject a concurrent or already-completed run, but allow the repair
          // sweep to restart this exact operation if the workflow itself failed.
          // Every provider/storage transition remains CAS/idempotency fenced in
          // Postgres, so recovery never creates a second logical operation.
          workflowIdReusePolicy: "ALLOW_DUPLICATE_FAILED_ONLY",
          args: [
            {
              accountId,
              workspaceId,
              operationId,
              baseTaskQueue: settings.temporalTaskQueue,
            },
          ],
        }),
      );
    },
    startRigProviderImageRefresh: async ({ workspaceId, versionId, contentHash }) => {
      return await startOnce(
        workflow.start("rigVerificationWorkflow", {
          taskQueue: settings.temporalTaskQueue,
          workflowId: rigProviderImageRefreshWorkflowId({ versionId, contentHash }),
          // One automatic attempt per version, content and day. A failed
          // rebuild is not retried by every following turn; the next day or
          // an explicit verify tries again.
          workflowIdReusePolicy: "REJECT_DUPLICATE",
          args: [{ workspaceId, versionId }],
        }),
      );
    },
    startDocumentIndexRound: async ({ workflowId, delayMs, input }) => {
      return await startOnce(
        workflow.start("documentIndexWorkflow", {
          taskQueue: settings.temporalTaskQueue,
          workflowId,
          workflowIdReusePolicy: "REJECT_DUPLICATE",
          startDelay: delayMs,
          args: [input],
        }),
      );
    },
    startBackgroundCommandCredentialRenewal: async (state) => {
      return await startOnce(
        workflow.start("backgroundCommandCredentialsWorkflow", {
          taskQueue: backgroundCommandCredentialsTaskQueue(settings.temporalTaskQueue),
          workflowId: backgroundCommandCredentialsWorkflowId(
            state.target.sessionId,
            state.target.attemptId,
          ),
          workflowIdReusePolicy: "ALLOW_DUPLICATE_FAILED_ONLY",
          args: [state],
        }),
      );
    },
  };
}
