import { createHash } from "node:crypto";
import type { Settings } from "@opengeni/config";
import {
  SESSION_WORKFLOW_WAKE_DISPATCH_REQUESTED_SIGNAL,
  SESSION_WORKFLOW_WAKE_DISPATCHER_WORKFLOW_ID,
  SESSION_WORKFLOW_WAKE_DISPATCHER_WORKFLOW_TYPE,
} from "@opengeni/core";
import {
  accountDeletionWork,
  eventOccurrenceProducerKey,
  type Database,
  type EventOccurrenceToStart,
} from "@opengeni/db";
import {
  type WorkflowClient,
  WorkflowExecutionAlreadyStartedError,
  WorkflowNotFoundError,
} from "@temporalio/client";
import { z } from "zod";
import type { DocumentIndexClient, SessionWorkflowClient } from "../app";

/**
 * A start whose deterministic workflow id is already running (a retry, a
 * duplicate trigger token or a lost start acknowledgement) is an idempotent
 * no-op rather than a failure.
 */
async function ignoreAlreadyStarted(start: Promise<unknown>): Promise<void> {
  try {
    await start;
  } catch (error) {
    if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
  }
}

/** The `client.workflow` methods the API's non-session starts use. */
export type ApiWorkflowStarter = Pick<WorkflowClient, "start" | "signalWithStart" | "getHandle">;

/** SessionWorkflowClient methods that start non-session workflows. */
export type NonSessionWorkflowClientMethods = Pick<
  SessionWorkflowClient,
  | "requestSessionWorkflowWakeDispatch"
  | "triggerScheduledTask"
  | "startRigVerification"
  | "startRecordingWorkflow"
  | "startRecordingSpeakerScan"
  | "startImportedRecordingSummary"
  | "startBrowserRecordingVideo"
  | "scheduleSessionArchive"
  | "scheduleSessionArchiveRestore"
  | "startAccountDeletion"
  | "scheduleTransientObjectDeletion"
  | "startKnowledgeFileRead"
>;

export type ApiNonSessionWorkflowStarts = {
  client: NonSessionWorkflowClientMethods;
  documentIndexer: DocumentIndexClient;
  startScheduledTaskEventRun: (occurrence: EventOccurrenceToStart) => Promise<void>;
  startOrgAgentPublishMove: (input: {
    accountId: string;
    agentId: string;
    operationId: string;
  }) => Promise<void>;
};

/**
 * The API's non-session workflow starts. `workflow` is the Temporal client's
 * `workflow` or the Postgres orchestrator's Temporal-shaped job starter
 * (docs/postgres-orchestrator.md §2.3), which throws the same
 * WorkflowExecutionAlreadyStartedError and WorkflowNotFoundError.
 */
export function createApiNonSessionWorkflowStarts(options: {
  settings: Pick<Settings, "temporalTaskQueue">;
  db: Database;
  workflow: ApiWorkflowStarter;
}): ApiNonSessionWorkflowStarts {
  const { settings, db } = options;
  const temporal = { workflow: options.workflow };
  const client: NonSessionWorkflowClientMethods = {
    requestSessionWorkflowWakeDispatch: async () => {
      await temporal.workflow.signalWithStart(SESSION_WORKFLOW_WAKE_DISPATCHER_WORKFLOW_TYPE, {
        taskQueue: settings.temporalTaskQueue,
        workflowId: SESSION_WORKFLOW_WAKE_DISPATCHER_WORKFLOW_ID,
        workflowIdReusePolicy: "ALLOW_DUPLICATE",
        args: [],
        signal: SESSION_WORKFLOW_WAKE_DISPATCH_REQUESTED_SIGNAL,
      });
    },
    triggerScheduledTask: async ({
      task,
      agentRunUsageIdempotencyKey,
      triggerWorkflowId,
      initiator,
      credentialRestriction,
      limitedCredential,
      triggerType = "manual",
    }) => {
      // Deterministic workflowId (derived from the trigger token by the
      // caller) + REJECT_DUPLICATE makes a retried manual trigger idempotent:
      // the second start collides on the id and is rejected instead of
      // spawning a second run. The shared idempotency key dedupes the charge.
      const workflowId = triggerWorkflowId;
      await ignoreAlreadyStarted(
        temporal.workflow.start("scheduledTaskFireWorkflow", {
          taskQueue: settings.temporalTaskQueue,
          workflowId,
          workflowIdReusePolicy: "REJECT_DUPLICATE",
          args: [
            {
              accountId: task.accountId,
              workspaceId: task.workspaceId,
              taskId: task.id,
              triggerType,
              agentRunUsageIdempotencyKey,
              initiator,
              ...(credentialRestriction ? { credentialRestriction } : {}),
              ...(limitedCredential ? { limitedCredential } : {}),
            },
          ],
        }),
      );
    },
    startRigVerification: async ({ workspaceId, changeId, versionId, workflowId }) => {
      const targetId = changeId ?? versionId;
      if (!targetId) {
        throw new Error("sandbox environment verification requires changeId or versionId");
      }
      await ignoreAlreadyStarted(
        temporal.workflow.start("rigVerificationWorkflow", {
          taskQueue: settings.temporalTaskQueue,
          workflowId: workflowId ?? `rig-verification-${targetId}-${crypto.randomUUID()}`,
          // A change keeps its attempt's workflow id while it is `verifying`. A
          // run whose worker died leaves it there, so asking again starts it anew.
          workflowIdReusePolicy: "ALLOW_DUPLICATE_FAILED_ONLY",
          args: [
            {
              workspaceId,
              ...(changeId ? { changeId } : {}),
              ...(versionId ? { versionId } : {}),
            },
          ],
        }),
      );
    },
    startRecordingWorkflow: async (work) => {
      const transcript = work.kind === "transcript" && work.versionId !== null;
      await ignoreAlreadyStarted(
        temporal.workflow.start(
          transcript ? "recordingTranscriptWorkflow" : "recordingDeletionWorkflow",
          {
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
          },
        ),
      );
    },
    startRecordingSpeakerScan: async (input) => {
      await ignoreAlreadyStarted(
        temporal.workflow.start("recordingSpeakerScanWorkflow", {
          taskQueue: settings.temporalTaskQueue,
          workflowId: `recording-speaker-scan:${input.recordingId}`,
          // One that ended (a long pause) starts again when audio does.
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [input],
        }),
      );
    },
    startImportedRecordingSummary: async (input) => {
      await ignoreAlreadyStarted(
        temporal.workflow.start("recordingImportedSummaryWorkflow", {
          taskQueue: settings.temporalTaskQueue,
          // One per version: a repeated import never starts a second summary.
          workflowId: `recording-imported-summary:${input.versionId}`,
          workflowIdReusePolicy: "ALLOW_DUPLICATE_FAILED_ONLY",
          args: [input],
        }),
      );
    },
    startBrowserRecordingVideo: async (input) => {
      await ignoreAlreadyStarted(
        temporal.workflow.start("browserRecordingVideoWorkflow", {
          taskQueue: settings.temporalTaskQueue,
          workflowId: `recording-browser-video:${input.recordingId}`,
          // A rerun after a finished one finds the recording made and stops,
          // and one after its deletion makes it again from the bundle.
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [input],
        }),
      );
    },
    scheduleSessionArchive: async (input) => {
      await ignoreAlreadyStarted(
        temporal.workflow.start("sessionArchiveRequestWorkflow", {
          taskQueue: settings.temporalTaskQueue,
          // One Archive, one run: an undone and repeated Archive has a new time.
          workflowId: `session-archive-request-${input.workspaceId}-${input.sessionId}-${Date.parse(input.archivedAt)}`,
          startDelay: Math.max(0, input.runAt.getTime() - Date.now()),
          args: [
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              subjectId: input.subjectId,
              archivedAt: input.archivedAt,
            },
          ],
        }),
      );
    },
    scheduleSessionArchiveRestore: async (input) => {
      await ignoreAlreadyStarted(
        temporal.workflow.start("sessionArchiveRestoreWorkflow", {
          taskQueue: settings.temporalTaskQueue,
          // One restore request, one run; a repeated request has a new time.
          workflowId: `session-archive-restore-${input.workspaceId}-${input.sessionId}-${Date.parse(input.requestedAt)}`,
          args: [
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              subjectId: input.subjectId,
            },
          ],
        }),
      );
    },
    startAccountDeletion: async (requestId) => {
      const workflowId = `account-deletion-${requestId}`;
      try {
        const execution = await temporal.workflow.getHandle(workflowId).describe();
        if (execution.status.name === "RUNNING") return;
      } catch (error) {
        if (!(error instanceof WorkflowNotFoundError)) throw error;
      }
      const ticket = await accountDeletionWork(db, "ticket", { requestId }, z.uuid());
      await ignoreAlreadyStarted(
        temporal.workflow.start("accountDeletionWorkflow", {
          taskQueue: settings.temporalTaskQueue,
          workflowId,
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [{ requestId, ticket }],
        }),
      );
    },
    scheduleTransientObjectDeletion: async ({ workspaceId, objectKeys, deleteAfter }) => {
      const keys = [...new Set(objectKeys)].sort();
      if (keys.length === 0) return;
      const digest = createHash("sha256").update(JSON.stringify(keys)).digest("hex");
      await ignoreAlreadyStarted(
        temporal.workflow.start("transientObjectDeletionWorkflow", {
          taskQueue: settings.temporalTaskQueue,
          // Keys already waiting keep their first deadline; once that run has
          // finished, the same keys can be scheduled again.
          workflowId: `transient-object-deletion-${workspaceId}-${digest}`,
          startDelay: Math.max(0, deleteAfter.getTime() - Date.now()),
          args: [{ workspaceId, objectKeys: keys }],
        }),
      );
    },
    startKnowledgeFileRead: async (input) => {
      await ignoreAlreadyStarted(
        temporal.workflow.start("knowledgeFileReadWorkflow", {
          taskQueue: settings.temporalTaskQueue,
          workflowId: `knowledge-file-read-${input.readId}`,
          // Asking again restarts a read that failed, and never one that ran to its end.
          workflowIdReusePolicy: "ALLOW_DUPLICATE_FAILED_ONLY",
          args: [input],
        }),
      );
    },
  };
  const documentIndexer: DocumentIndexClient = {
    indexDocument: async (input) => {
      const { documentId } = input;
      const workflowId = `document-index-${documentId}-${crypto.randomUUID()}`;
      await temporal.workflow.start("documentIndexWorkflow", {
        taskQueue: settings.temporalTaskQueue,
        workflowId,
        args: [input],
      });
    },
  };
  return {
    client,
    documentIndexer,
    // An event occurrence's run. The workflow id is the occurrence's producer
    // key, so a retried start collides instead of starting a second run.
    startScheduledTaskEventRun: async (occurrence: EventOccurrenceToStart) => {
      await ignoreAlreadyStarted(
        temporal.workflow.start("scheduledTaskFireWorkflow", {
          taskQueue: settings.temporalTaskQueue,
          workflowId: eventOccurrenceProducerKey(occurrence.id),
          workflowIdReusePolicy: "REJECT_DUPLICATE",
          args: [
            {
              accountId: occurrence.accountId,
              workspaceId: occurrence.workspaceId,
              taskId: occurrence.taskId,
              triggerType: "event",
            },
          ],
        }),
      );
    },
    // A publish that moves running chats. One operation, one run.
    startOrgAgentPublishMove: async (input) => {
      await ignoreAlreadyStarted(
        temporal.workflow.start("orgAgentPublishMoveWorkflow", {
          taskQueue: settings.temporalTaskQueue,
          workflowId: `org-agent-publish-move-${input.operationId}`,
          workflowIdReusePolicy: "REJECT_DUPLICATE",
          args: [
            {
              accountId: input.accountId,
              agentId: input.agentId,
              operationId: input.operationId,
            },
          ],
        }),
      );
    },
  };
}
