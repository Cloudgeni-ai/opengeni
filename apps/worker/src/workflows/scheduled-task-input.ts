import type { TurnInitiator } from "@opengeni/contracts";
import type { DispatchScheduledTaskRunInput } from "../activities/types";

/**
 * The scheduled-task fire workflow's input and its dispatch mapping, free of
 * the Temporal workflow SDK so the Postgres orchestrator's fire job uses the
 * same code (docs/postgres-orchestrator.md §2.3).
 */
type ScheduledTaskFireWorkflowBase = {
  accountId: string;
  workspaceId: string;
  taskId: string;
};

export type ScheduledTaskFireWorkflowInput = ScheduledTaskFireWorkflowBase &
  (
    | {
        triggerType: "scheduled";
        /**
         * The task's clock revision when this fire's schedule was written
         * (Temporal) or enqueued (Postgres). Absent means zero.
         */
        clockRevision?: number;
        agentRunUsageIdempotencyKey?: never;
        initiator?: never;
        credentialRestriction?: never;
        limitedCredential?: never;
      }
    | {
        /**
         * Events matched the automation. The workflow id is the occurrence's
         * producer key, `scheduled-task-event:<occurrenceId>`.
         */
        triggerType: "event";
        agentRunUsageIdempotencyKey?: never;
        initiator?: never;
        credentialRestriction?: never;
        limitedCredential?: never;
      }
    | {
        triggerType: "manual" | "initial" | "provider_event" | "retry" | "repair";
        agentRunUsageIdempotencyKey: string;
        initiator: TurnInitiator;
        credentialRestriction?: "developer_setup";
        /** The caller used a credential limited to selected workspaces; limits this run only. */
        limitedCredential?: true;
      }
  );

export function scheduledTaskDispatchInput(
  input: ScheduledTaskFireWorkflowInput,
  producerKey: string,
): DispatchScheduledTaskRunInput {
  const base = {
    workspaceId: input.workspaceId,
    taskId: input.taskId,
    producerKey,
  };
  if (input.triggerType === "scheduled" && input.clockRevision !== undefined) {
    return { ...base, triggerType: input.triggerType, clockRevision: input.clockRevision };
  }
  if (input.triggerType === "scheduled" || input.triggerType === "event") {
    return { ...base, triggerType: input.triggerType };
  }
  return {
    ...base,
    triggerType: input.triggerType,
    agentRunUsageIdempotencyKey: input.agentRunUsageIdempotencyKey,
    initiator: input.initiator,
    ...(input.credentialRestriction === "developer_setup"
      ? { credentialRestriction: input.credentialRestriction }
      : {}),
    ...(input.limitedCredential ? { limitedCredential: true as const } : {}),
  };
}
