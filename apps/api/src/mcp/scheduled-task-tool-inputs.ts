import * as z4 from "zod/v4";
import {
  CreateScheduledTaskRequest,
  type GitHubRepository,
  type ResourceRef,
  type ScheduledTask,
  ScheduledTaskAgentConfigInput,
  UpdateScheduledTaskRequest,
  stableJson,
} from "@opengeni/contracts";
import type { validatedScheduledTaskUpdate } from "@opengeni/core";
import { githubRepositoryResourceRef } from "../github-access";
import { scheduleTimeZoneFacts } from "../scheduled-task-time-zone";
import { contractToolInput } from "./contract-input";
import { mcpMutationReceipt } from "./receipts";
import {
  SCHEDULED_TASK_TOOL_OMITTED_AGENT_CONFIG,
  scheduledTaskAgentNameToolInput,
  scheduledTaskCreateToolInput as buildScheduledTaskCreateToolInput,
  scheduledTaskCreateToolValidation,
  scheduledTaskEventsToolInput,
  scheduledTaskOverlapPolicyToolInput,
  scheduledTaskScheduleToolInput,
  scheduledTaskUpdateToolValidation,
} from "./scheduled-task-input";

/**
 * Build a caller-independent tool input once per process. Zod construction and
 * JSON Schema conversion are a large part of building the per-request server.
 */
function staticToolInput<T>(build: () => T): () => T {
  let value: T | undefined;
  return () => (value ??= build());
}

// Whether a calling chat exists decides what the input accepts; which chat it is
// does not, and the tool resolves the call again with the real one.
const ANY_CALLING_CHAT = "00000000-0000-4000-8000-000000000000";

const createToolInput = (events: boolean, fromChat: boolean) =>
  staticToolInput(() =>
    contractToolInput(
      buildScheduledTaskCreateToolInput({ events }),
      scheduledTaskCreateToolValidation(fromChat ? ANY_CALLING_CHAT : null),
    ),
  );
const scheduledTaskCreateToolInputs = {
  withEvents: { fromChat: createToolInput(true, true), withoutChat: createToolInput(true, false) },
  withoutEvents: {
    fromChat: createToolInput(false, true),
    withoutChat: createToolInput(false, false),
  },
};

export const scheduledTaskCreateToolInput = (events: boolean, fromChat: boolean) =>
  scheduledTaskCreateToolInputs[events ? "withEvents" : "withoutEvents"][
    fromChat ? "fromChat" : "withoutChat"
  ]();

const buildScheduledTaskUpdateToolInput = (events: boolean) =>
  contractToolInput(
    z4
      .object({
        ...UpdateScheduledTaskRequest.out.shape,
        id: z4.string().uuid(),
        schedule: scheduledTaskScheduleToolInput().optional(),
        overlapPolicy: scheduledTaskOverlapPolicyToolInput(),
        action: CreateScheduledTaskRequest.options[1].out.shape.action.optional(),
        agentConfig: z4
          .object(ScheduledTaskAgentConfigInput.shape)
          .omit(SCHEDULED_TASK_TOOL_OMITTED_AGENT_CONFIG)
          .strict()
          .optional(),
        agentConfigPatch: z4
          .object({
            ...UpdateScheduledTaskRequest.out.shape.agentConfigPatch.unwrap().shape,
            agentName: scheduledTaskAgentNameToolInput(),
          })
          .strict()
          .optional()
          .describe(
            "Change prompt, model, reasoningEffort or the agent (agentName or agentId; null removes it) without replacing agentConfig.",
          ),
        ...(events ? { events: scheduledTaskEventsToolInput() } : {}),
      })
      // Only a person pins connector accounts; agents never do.
      .omit({
        agentLearning: true,
        connectionAuthorities: true,
        pinnedAccounts: true,
        pinnedAccountsRequired: true,
        // Agents choose overlapPolicy interrupt.
        steersAnyTurn: true,
        ...(events ? {} : { events: true as const }),
      })
      .strict(),
    scheduledTaskUpdateToolValidation(),
  );

const scheduledTaskUpdateToolInputs = {
  withEvents: staticToolInput(() => buildScheduledTaskUpdateToolInput(true)),
  withoutEvents: staticToolInput(() => buildScheduledTaskUpdateToolInput(false)),
};

export const scheduledTaskUpdateToolInput = (events: boolean) =>
  events
    ? scheduledTaskUpdateToolInputs.withEvents()
    : scheduledTaskUpdateToolInputs.withoutEvents();

/**
 * What a create or edit settled beyond the agent's call: the zone when the
 * call left it out, and that only its owner sees it, when that is so.
 */
export function savedScheduleFacts(
  task: Pick<ScheduledTask, "visibility">,
  timeZoneDefault: Parameters<typeof scheduleTimeZoneFacts>[0],
): { facts?: Record<string, string> } {
  const facts = {
    ...scheduleTimeZoneFacts(timeZoneDefault),
    ...(task.visibility === "private" ? { visibility: "private" } : {}),
  };
  return Object.keys(facts).length > 0 ? { facts } : {};
}

/**
 * Say when an active schedule was saved after its last possible run: a one-time
 * run or an interval end in the past. The scheduler counts from the save
 * (updatedAt), so such a schedule never starts a run by itself.
 */
export function pastScheduleWarnings(
  task: Pick<ScheduledTask, "status" | "schedule" | "updatedAt">,
): string[] {
  const { schedule } = task;
  if (task.status !== "active") return [];
  const passed = (time: string) => Date.parse(time) <= Date.parse(task.updatedAt);
  if (schedule.type === "once" && passed(schedule.runAt)) {
    return [
      `The one-time run time ${schedule.runAt} had already passed when this was saved, so the schedule starts no run. Set a future runAt, or run it now with scheduled_tasks_trigger.`,
    ];
  }
  if (schedule.type === "interval" && schedule.endAt && passed(schedule.endAt)) {
    return [
      `The interval's endAt ${schedule.endAt} had already passed when this was saved, so the schedule starts no run. Set a later endAt or remove it.`,
    ];
  }
  return [];
}

export function scheduledTaskReceipt(
  operation: string,
  task: ScheduledTask,
  outcome: "created" | "updated" | "unchanged" | "triggered" | "partial_failure",
  changed: boolean,
  options: {
    partialFailure?: { stage: string; retryable: boolean };
    warnings?: string[];
    idempotencyStatus?: "not_supported" | "not_requested" | "applied" | "replayed" | "unknown";
    facts?: Record<string, string | number | boolean | null>;
  } = {},
) {
  return mcpMutationReceipt({
    operation,
    committed: true,
    outcome,
    changed,
    resource: {
      type: "scheduled_task",
      id: task.id,
      version: task.updatedAt,
      state: task.status,
    },
    timestamp: task.updatedAt,
    idempotency: { status: options.idempotencyStatus ?? "not_supported" },
    ...(options.partialFailure ? { partialFailure: options.partialFailure } : {}),
    ...(options.warnings ? { warnings: options.warnings } : {}),
    ...(options.facts ? { facts: options.facts } : {}),
    nextAction: { tool: "scheduled_tasks_get", arguments: { id: task.id } },
  });
}

export function scheduledTaskUpdateChangesState(
  task: ScheduledTask,
  update: Awaited<ReturnType<typeof validatedScheduledTaskUpdate>>,
): boolean {
  if (update.name !== undefined && update.name !== task.name) return true;
  if (update.status !== undefined && update.status !== task.status) return true;
  // Set only when the edit changes who can see it.
  if (update.visibility !== undefined) return true;
  if (update.schedule !== undefined && stableJson(update.schedule) !== stableJson(task.schedule)) {
    return true;
  }
  if (update.runMode !== undefined && update.runMode !== task.runMode) return true;
  if (update.overlapPolicy !== undefined && update.overlapPolicy !== task.overlapPolicy)
    return true;
  if (update.steersAnyTurn !== undefined && update.steersAnyTurn !== (task.steersAnyTurn === true))
    return true;
  if (
    update.agentConfig !== undefined &&
    stableJson(update.agentConfig) !== stableJson(task.agentConfig)
  ) {
    return true;
  }
  if (update.targetSessionId !== undefined && update.targetSessionId !== task.targetSessionId) {
    return true;
  }
  if (
    update.reusableSessionId !== undefined &&
    update.reusableSessionId !== task.reusableSessionId
  ) {
    return true;
  }
  if (update.rigId !== undefined && update.rigId !== task.rigId) return true;
  if (update.metadata !== undefined && stableJson(update.metadata) !== stableJson(task.metadata)) {
    return true;
  }
  return false;
}

/**
 * Project one allowlisted GitHub App repository into the resource an agent or
 * scheduled task attaches. Every listed repository is in the workspace
 * allowlist, public or private, so every resource carries the stable ids
 * that mint the scoped installation token; a bare URI would clone anonymously
 * and could never push.
 */
export function repositoryWithScheduledTaskResource(
  repository: GitHubRepository,
): GitHubRepository & { resource: ResourceRef } {
  return { ...repository, resource: githubRepositoryResourceRef(repository) };
}
