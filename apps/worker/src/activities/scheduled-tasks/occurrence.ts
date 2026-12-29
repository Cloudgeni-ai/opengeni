import {
  LIMITED_CREDENTIAL_CONTEXT_KEY,
  SCHEDULED_TASK_OCCURRENCE_PAYLOAD_MAX_BYTES,
  type ScheduledTask,
  type ScheduledTaskRun,
  type ScheduledTaskRunAcceptedExecution,
  type SessionSystemUpdatePayload,
  type ToolRef,
  TurnExecutionPolicyV1,
  type TurnInitiator,
  metadataWithTurnExecutionPolicyV1,
  stableJson,
} from "@opengeni/contracts";
import {
  scheduledOccurrenceEvents,
  scheduledTaskCalendarOccurrence,
  scheduledTaskNextCalendarFire,
} from "@opengeni/core";
import {
  type Database,
  ObsoleteScheduledTaskFire,
  claimScheduledTaskFire,
  enqueueScheduledTaskScheduleReconciliation,
  getEventOccurrenceForScheduledTaskRun,
  scheduledRunHasLimitedCredential,
} from "@opengeni/db";
import { Context } from "@temporalio/activity";
import { scheduledUserMessagePayload } from "../common";
import type { DispatchScheduledTaskRunInput } from "../types";

type ScheduledTemporalActivityIdentity = {
  namespace: string;
  workflowExecution?: { workflowId: string; runId: string };
  activityId: string;
};

/**
 * A run someone or something asked for explicitly, carrying its own charging
 * identity and initiator. Schedule and event runs act with the automation's
 * own authority instead.
 */
export function isManualScheduledTaskTrigger(
  input: DispatchScheduledTaskRunInput,
): input is Extract<DispatchScheduledTaskRunInput, { initiator: TurnInitiator }> {
  return input.triggerType !== "scheduled" && input.triggerType !== "event";
}

/** A run's chat update. An event run also carries the events that caused it. */
export async function scheduledOccurrencePayloadForRun(
  db: Database,
  input: {
    task: ScheduledTask;
    run: Pick<ScheduledTaskRun, "id" | "workspaceId" | "triggerType">;
    tools: ToolRef[];
    degradedAccounts: readonly { serverId: string }[];
  },
): Promise<Extract<SessionSystemUpdatePayload, { type: "scheduled_occurrence" }>> {
  const payload = scheduledUserMessagePayload(
    input.task.agentConfig.prompt,
    input.task.agentConfig.resources,
    input.tools,
    input.task.id,
    input.run.id,
    input.degradedAccounts,
  );
  if (input.run.triggerType !== "event") return payload;
  const occurrence = await getEventOccurrenceForScheduledTaskRun(
    db,
    input.run.workspaceId,
    input.run.id,
  );
  if (!occurrence) return payload;
  const used = Buffer.byteLength(JSON.stringify(payload), "utf8");
  return {
    ...payload,
    events: scheduledOccurrenceEvents({
      occurrenceId: occurrence.id,
      eventCount: occurrence.eventCount,
      gapBefore: occurrence.gapBefore,
      summaries: occurrence.summaries,
      events: occurrence.events,
      // Room left under the internal-update bound, less the key and some slack.
      budgetBytes: SCHEDULED_TASK_OCCURRENCE_PAYLOAD_MAX_BYTES - used - 512,
    }),
  };
}

export function scheduledTaskRunExecutionPolicy(
  policy: TurnExecutionPolicyV1,
  input: DispatchScheduledTaskRunInput,
  creatorRestriction?: "developer_setup",
): TurnExecutionPolicyV1 {
  return creatorRestriction === "developer_setup" ||
    (isManualScheduledTaskTrigger(input) && input.credentialRestriction === "developer_setup")
    ? { ...policy, credentialRestriction: "developer_setup" }
    : policy;
}

/** Marks the chat update of a run whose schedule or caller used a limited credential. */
export function scheduledRunLimitLineage(
  acceptedExecution: ScheduledTaskRunAcceptedExecution,
): Record<string, true> {
  return scheduledRunHasLimitedCredential(acceptedExecution)
    ? { [LIMITED_CREDENTIAL_CONTEXT_KEY]: true }
    : {};
}

/** Only a creator ceiling is standing; a manual caller ceiling is per-run. */
export function scheduledSessionExecutionPolicyMetadata(
  policy: unknown,
  creatorRestriction?: "developer_setup",
): Record<string, unknown> {
  if (policy === undefined || policy === null) return {};
  const acceptedPolicy = TurnExecutionPolicyV1.parse(policy);
  return creatorRestriction === "developer_setup" &&
    acceptedPolicy.credentialRestriction === "developer_setup"
    ? metadataWithTurnExecutionPolicyV1({}, acceptedPolicy)
    : {};
}

export function scheduledTaskRunProducerKey(
  input: DispatchScheduledTaskRunInput,
  suppliedActivityIdentity?: ScheduledTemporalActivityIdentity,
): string {
  if (input.producerKey) return input.producerKey;
  if (isManualScheduledTaskTrigger(input)) return input.agentRunUsageIdempotencyKey;

  let info = suppliedActivityIdentity;
  if (!info) {
    try {
      info = Context.current().info;
    } catch {
      throw new Error(
        "scheduled task delivery without a producer key requires a Temporal activity execution",
      );
    }
  }
  if (!info.workflowExecution) {
    throw new Error("scheduled task Temporal activity is missing its workflow execution identity");
  }
  return `scheduled-temporal:${stableJson({
    namespace: info.namespace,
    workflowId: info.workflowExecution.workflowId,
  })}`;
}

/**
 * A Temporal schedule starts each fire's workflow under the schedule's
 * workflow id with the fire's nominal time appended, like
 * `…-workflow-2027-03-28T01:00:00Z`; the producer key is that workflow id.
 */
const SCHEDULED_FIRE_NOMINAL_TIME = /-(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)$/;

/** The nominal time of a clock schedule's fire, or null for other producers. */
export function scheduledFireNominalTime(producerKey: string): Date | null {
  const match = SCHEDULED_FIRE_NOMINAL_TIME.exec(producerKey);
  if (!match) return null;
  const firedAt = new Date(match[1]!);
  return Number.isNaN(firedAt.getTime()) ? null : firedAt;
}

/**
 * When a clock schedule fires next after one of its fires: one interval
 * later, or a calendar schedule's local time on its next day in its own time
 * zone (a day can be 22 to 26 hours long). A fire processed after that was
 * already followed by the next one being due.
 */
export function scheduledClockNextFireAt(
  schedule: Extract<ScheduledTask["schedule"], { type: "interval" | "calendar" }>,
  firedAt: Date,
): Date {
  if (schedule.type === "interval") {
    return new Date(firedAt.getTime() + schedule.everySeconds * 1_000);
  }
  // Every calendar schedule runs on at least one day of the week.
  return (
    scheduledTaskNextCalendarFire(schedule, firedAt) ??
    new Date(firedAt.getTime() + 7 * 24 * 60 * 60 * 1000)
  );
}

/**
 * Whether this clock fire runs (docs/scheduled-task-access.md, "Missed and
 * repeated fires"): fires missed while Opengeni or Temporal was down give one
 * catch-up run instead of one run each, and a calendar time repeated by the
 * clocks going back runs once. Fires without a nominal time run as before.
 */
export async function claimClockFire(
  db: Database,
  task: ScheduledTask,
  producerKey: string,
  clockRevision: number | undefined,
): Promise<boolean> {
  const firedAt = scheduledFireNominalTime(producerKey);
  const schedule = task.schedule;
  if (schedule.type === "manual" && (firedAt || clockRevision !== undefined)) {
    throw new ObsoleteScheduledTaskFire();
  }
  if (!firedAt || (schedule.type !== "interval" && schedule.type !== "calendar")) return true;
  const claim = await claimScheduledTaskFire(db, {
    workspaceId: task.workspaceId,
    taskId: task.id,
    firedAt,
    clockRevision: clockRevision ?? 0,
    nextFireAt: scheduledClockNextFireAt(schedule, firedAt),
    // The occurrence: Temporal's extra fires around a clock change (Oslo
    // 01:30 again at 02:30 summer time) belong to the occurrence that already
    // ran. Any other fire, such as one of the time before an edit, keeps its
    // own local minute.
    localTime:
      schedule.type === "calendar" ? scheduledTaskCalendarOccurrence(schedule, firedAt) : null,
  });
  if (schedule.type === "calendar" && claim.temporalSpecStale) {
    // The spec lacks this schedule's coming spring-forward fires: the API
    // writes it again. Best effort; the next fire asks again.
    await enqueueScheduledTaskScheduleReconciliation(db, task.workspaceId, task.id).catch(
      (error: unknown) =>
        console.warn("scheduled task spec refresh request failed", {
          workspaceId: task.workspaceId,
          taskId: task.id,
          error: error instanceof Error ? error.message : String(error),
        }),
    );
  }
  if (!claim.runs) {
    console.info("scheduled task fire merged", {
      workspaceId: task.workspaceId,
      taskId: task.id,
      firedAt: firedAt.toISOString(),
    });
  }
  return claim.runs;
}
