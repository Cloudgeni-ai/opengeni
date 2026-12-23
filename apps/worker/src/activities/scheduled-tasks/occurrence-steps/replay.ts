import type { Settings } from "@opengeni/config";
import { type ScheduledTask, TurnExecutionPolicyV1 } from "@opengeni/contracts";
import {
  type Database,
  SCHEDULED_TASK_DISPATCH_EXHAUSTED,
  enqueueAppSyncRun,
  eventOccurrenceGaveBack,
  getScheduledTaskRunAcceptedExecution,
  getScheduledTaskRunByProducerKey,
  markScheduledTaskRunFailedIfQueued,
} from "@opengeni/db";
import { workflowIdForSession } from "../../common";
import type {
  ControlActivityServices,
  DispatchScheduledTaskRunInput,
  DispatchScheduledTaskRunResult,
} from "../../types";
import { scheduledAdmissionRefusalResult, scheduledRunTerminalResult } from "../dispatch-outcomes";
import {
  recoverBoundScheduledTaskDispatch,
  replayScheduledTaskDispatch,
} from "../dispatch-recovery";
import { scheduledRunRecoveryTerminalError } from "../session-binding";
import { recordScheduledTaskFiredUsage } from "./usage";

const KNOWLEDGE_SOURCE_SYNC_REMOVED_ERROR = "knowledge_source_sync_retired";

/** An occurrence delivered again answers from the run its first delivery accepted. */
export async function replayEarlierDelivery({
  input,
  baseService,
  db,
  bus,
  wakeSessionWorkflow,
  settingsForTask,
  stableProducerKey,
}: {
  input: DispatchScheduledTaskRunInput;
  baseService: ControlActivityServices;
  db: Database;
  bus: ControlActivityServices["bus"];
  wakeSessionWorkflow: ControlActivityServices["wakeSessionWorkflow"];
  settingsForTask: (
    task: ScheduledTask,
    retainedProductModelId?: string | null,
  ) => Promise<Settings>;
  stableProducerKey: string;
}): Promise<{ exit: DispatchScheduledTaskRunResult | null }> {
  const priorRun = await getScheduledTaskRunByProducerKey(db, {
    workspaceId: input.workspaceId,
    taskId: input.taskId,
    triggerType: input.triggerType,
    producerKey: stableProducerKey,
  });
  // An attempt that gave its events back without a run starts nothing any more.
  if (
    !priorRun &&
    input.triggerType === "event" &&
    (await eventOccurrenceGaveBack(db, input.workspaceId, stableProducerKey))
  ) {
    return { exit: { action: "blocked", reason: "scheduled_run_terminal" } };
  }
  if (priorRun?.error === SCHEDULED_TASK_DISPATCH_EXHAUSTED) {
    return { exit: scheduledRunTerminalResult(priorRun.error) };
  }
  // An App data sync runs no model: the run is queued for the API's
  // executor, which calls the tool and writes the App's data.
  if (priorRun?.actionKind === "app_sync") {
    if (priorRun.status === "queued" || priorRun.status === "dispatched") {
      await enqueueAppSyncRun(db, {
        accountId: priorRun.accountId,
        workspaceId: priorRun.workspaceId,
        taskId: priorRun.taskId,
        runId: priorRun.id,
      });
      return { exit: { action: "handed_off", runId: priorRun.id } };
    }
    return { exit: scheduledRunTerminalResult(priorRun.error) };
  }
  if (priorRun?.actionKind === "agent_turn") {
    if (priorRun.admissionDiagnostic || priorRun.admissionRefusal) {
      return { exit: scheduledAdmissionRefusalResult(priorRun) };
    }
    const acceptedExecution = await getScheduledTaskRunAcceptedExecution(db, {
      workspaceId: input.workspaceId,
      runId: priorRun.id,
    });
    if (!acceptedExecution) {
      if (
        priorRun.status === "succeeded" ||
        priorRun.status === "failed" ||
        priorRun.status === "skipped"
      ) {
        return { exit: scheduledRunTerminalResult(priorRun.error) };
      }
      throw new Error("scheduled agent run is missing accepted execution truth");
    }
    // A queued run accepted for a Knowledge source sync schedule (removed)
    // settles failed once instead of recovering a session.
    if (
      priorRun.status === "queued" &&
      (acceptedExecution.task.action.kind !== "agent_turn" ||
        acceptedExecution.task.agentConfig.knowledgeSource)
    ) {
      await markScheduledTaskRunFailedIfQueued(
        db,
        priorRun.workspaceId,
        priorRun.id,
        KNOWLEDGE_SOURCE_SYNC_REMOVED_ERROR,
      );
      return { exit: scheduledRunTerminalResult(KNOWLEDGE_SOURCE_SYNC_REMOVED_ERROR) };
    }
    await recordScheduledTaskFiredUsage(db, acceptedExecution, priorRun);
    if (priorRun.status === "dispatched") {
      return {
        exit: await replayScheduledTaskDispatch({
          db,
          wakeSessionWorkflow,
          task: acceptedExecution.task,
          run: priorRun,
          acceptedExecution,
        }),
      };
    }
    if (priorRun.status === "queued") {
      const acceptedPolicy = acceptedExecution.turnExecutionPolicy
        ? TurnExecutionPolicyV1.parse(acceptedExecution.turnExecutionPolicy)
        : null;
      const settings = await settingsForTask(
        acceptedExecution.task,
        acceptedPolicy?.productModelId ??
          acceptedExecution.targetSessionExecution?.model ??
          acceptedExecution.resolvedModel,
      );
      try {
        return {
          exit: await recoverBoundScheduledTaskDispatch({
            db,
            observability: baseService.observability,
            bus,
            settings,
            wakeSessionWorkflow,
            run: priorRun,
            acceptedExecution,
            input,
          }),
        };
      } catch (error) {
        const terminalError = scheduledRunRecoveryTerminalError(error);
        if (!terminalError) throw error;
        await markScheduledTaskRunFailedIfQueued(
          db,
          priorRun.workspaceId,
          priorRun.id,
          terminalError.code,
        );
        return { exit: scheduledRunTerminalResult(terminalError.code) };
      }
    }
    if (priorRun.status === "succeeded") {
      if (!priorRun.sessionId || !priorRun.triggerEventId) {
        throw new Error("succeeded scheduled run is missing its delivery identity");
      }
      return {
        exit: {
          action: acceptedExecution.task.runMode === "new_session_per_run" ? "start" : "signal",
          accountId: acceptedExecution.task.accountId,
          workspaceId: acceptedExecution.task.workspaceId,
          sessionId: priorRun.sessionId,
          triggerEventId: priorRun.triggerEventId,
          workflowId: workflowIdForSession(priorRun.sessionId),
          workflowWakeRevision: null,
        },
      };
    }
    if (priorRun.status === "failed" || priorRun.status === "skipped") {
      return { exit: scheduledRunTerminalResult(priorRun.error) };
    }
  }
  return { exit: null };
}
