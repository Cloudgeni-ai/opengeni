import { z } from "zod";
import * as primitives from "../primitives";
import { SessionVisibility } from "../access/user-resources";
import { AgentLearningOverrides } from "../agent-learning";
import { McpConnectionAccountSelections } from "../connections/mcp-accounts";
import { defineSchema } from "../define-schema";
import { ScheduledTaskEventsInput } from "../event-triggers";
import { ReasoningEffort } from "../reasoning-effort";
import { VaultPolicy } from "../vaults";
import { rejectingRemovedFields } from "../workspaces/environment-variables";
import {
  SCHEDULED_TASK_CREATE_ONLY_FIELDS,
  ScheduledTaskAgentConfigInput,
  ScheduledTaskNameInput,
  refineScheduledTaskGeneratedChatFields,
  scheduledTaskBoundedString,
} from "./agent-config";
import {
  ScheduledTaskAction,
  ScheduledTaskOverlapPolicy,
  ScheduledTaskRunMode,
  ScheduledTaskScheduleSpec,
  ScheduledTaskStatus,
} from "./schedule";

/** Reviewable access consequences of moving a schedule to another chat. */
export const ScheduledTaskTargetAccessChange = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      code: z.literal("scheduled_target_access_change"),
      targetSessionId: z.uuid(),
      removedRigId: z.uuid().nullable(),
      resolution: z.string().max(512),
    })
    .strict(),
);

export const UpdateScheduledTaskRequest = /* @__PURE__ */ rejectingRemovedFields(
  ["selectedHostMcpDelegations", "connectionAccounts"],
  z
    .object({
      agentLearning: z
        .object({
          scope: z.enum(["workspace", "personal"]),
          baselineScope: z.enum(["workspace", "personal"]).optional(),
          operationId: z.uuid(),
          expectedVersion: primitives.nonnegativeInteger,
          settings: AgentLearningOverrides,
        })
        .strict()
        .optional(),
      name: ScheduledTaskNameInput.optional(),
      schedule: ScheduledTaskScheduleSpec.optional(),
      runMode: ScheduledTaskRunMode.optional(),
      overlapPolicy: ScheduledTaskOverlapPolicy.optional(),
      /** With `steer`: a run also takes over from a turn someone else started. */
      steersAnyTurn: z.boolean().optional(),
      action: ScheduledTaskAction.optional(),
      targetSessionId: z.string().uuid().nullable().optional(),
      /** Vault narrowing for every run. */
      vaultPolicy: VaultPolicy.optional(),
      /**
       * Change who can see it. Only the owner can, and a schedule posting into an
       * Only me chat stays Only me. Omitted: unchanged, unless the edit adds an
       * event source only the owner sees; it then becomes Only me.
       */
      visibility: SessionVisibility.optional(),
      connectionAuthorities: z.never().optional(),
      /**
       * Replace the person-pinned connector accounts of a schedule that starts
       * its own session; `[]` unpins every connector. Omitted keeps the pins.
       */
      pinnedAccounts: McpConnectionAccountSelections.optional(),
      /** Skip occurrences instead of running without an unusable pinned account. */
      pinnedAccountsRequired: primitives.optionalBoolean,

      /** Compare against the reviewed execution digest; rejects concurrent edits. */
      expectedExecutionDigest: z.string().min(1).max(128).optional(),
      /** Accept a retarget's explicitly reported changes to attached access. */
      adoptSessionSettings: z.literal(true).optional(),
      /** Lossless instruction edit; all other saved fields are preserved. */
      prompt: ScheduledTaskAgentConfigInput.shape.prompt.optional(),

      agentConfig: ScheduledTaskAgentConfigInput.optional(),
      // Narrow, lossless update: never reconstruct agentConfig from its
      // bounded MCP projection. Full agentConfig retains replacement semantics.
      agentConfigPatch: z
        .object({
          prompt: ScheduledTaskAgentConfigInput.shape.prompt.optional(),
          model: scheduledTaskBoundedString(512, "scheduled task model").optional(),
          reasoningEffort: ReasoningEffort.optional(),
          /** The agent each run's chat is with; null runs without one. */
          agentId: primitives.uuid.nullable().optional(),
        })
        .strict()
        .refine((patch) => Object.keys(patch).length > 0, {
          message: "agentConfigPatch requires prompt, model, reasoningEffort or agentId",
        })
        .optional(),
      status: ScheduledTaskStatus.optional(),
      // The rig each run binds to (M3); null clears it. Its active version is
      // resolved per fire, so an update takes effect on the next dispatch.
      rigId: z.string().uuid().nullable().optional(),
      metadata: z.record(primitives.string, z.unknown()).optional(),
      /** Replace the event triggers and event run policy; `{ triggers: [] }` removes every trigger. */
      events: ScheduledTaskEventsInput.optional(),
    })
    .superRefine((value, context) => {
      if (value.adoptSessionSettings && !value.expectedExecutionDigest) {
        context.addIssue({
          code: "custom",
          path: ["expectedExecutionDigest"],
          message:
            "Review the current schedule and supply expectedExecutionDigest when accepting destination access changes",
        });
      }
      if (
        value.prompt !== undefined &&
        (value.agentConfig || value.agentConfigPatch?.prompt !== undefined)
      ) {
        context.addIssue({
          code: "custom",
          path: ["prompt"],
          message: "Supply prompt once, without agentConfig replacement or agentConfigPatch.prompt",
        });
      }
      if (value.agentConfig && value.agentConfigPatch) {
        context.addIssue({
          code: "custom",
          path: ["agentConfigPatch"],
          message: "agentConfigPatch cannot be combined with agentConfig replacement",
        });
      }
      for (const field of SCHEDULED_TASK_CREATE_ONLY_FIELDS) {
        if (value.agentConfig?.[field] === undefined) continue;
        context.addIssue({
          code: "custom",
          path: ["agentConfig", field],
          message: `${field} is set when a task is created; create the task again to change it`,
        });
      }
      if (value.targetSessionId && value.runMode && value.runMode !== "existing_session") {
        context.addIssue({
          code: "custom",
          path: ["targetSessionId"],
          message: "targetSessionId requires runMode=existing_session",
        });
      }
      if (value.runMode === "existing_session" && value.targetSessionId === null) {
        context.addIssue({
          code: "custom",
          path: ["targetSessionId"],
          message: "targetSessionId cannot be null when runMode=existing_session",
        });
      }
      if (
        (value.runMode === "existing_session" || Boolean(value.targetSessionId)) &&
        ((value.pinnedAccounts?.length ?? 0) > 0 || value.pinnedAccountsRequired === true)
      ) {
        context.addIssue({
          code: "custom",
          path: ["pinnedAccounts"],
          message:
            "An existing-chat schedule uses that chat's connectors with the owner's current accounts; pin accounts only on a schedule that starts its own session",
        });
      }
      if (
        value.agentConfig?.goal &&
        (value.runMode === "existing_session" || Boolean(value.targetSessionId))
      ) {
        context.addIssue({
          code: "custom",
          path: ["agentConfig", "goal"],
          message: "agentConfig.goal cannot be used with an existing-session target",
        });
      }
      if (
        value.agentConfig &&
        (value.runMode === "existing_session" || Boolean(value.targetSessionId))
      ) {
        refineScheduledTaskGeneratedChatFields(value.agentConfig, context);
      }
      if (
        value.agentConfig?.executionTarget &&
        (value.runMode === "existing_session" || Boolean(value.targetSessionId))
      ) {
        context.addIssue({
          code: "custom",
          path: ["agentConfig", "executionTarget"],
          message: "executionTarget cannot be used with an existing-session target",
        });
      }
      if (
        value.agentConfig?.machineTarget &&
        (value.runMode === "existing_session" || Boolean(value.targetSessionId))
      ) {
        context.addIssue({
          code: "custom",
          path: ["agentConfig", "machineTarget"],
          message: "machineTarget cannot be used with an existing-session target",
        });
      }
    }),
);

export type UpdateScheduledTaskRequest = z.infer<typeof UpdateScheduledTaskRequest>;

/**
 * Manual-trigger body. `triggerId` is a client-supplied idempotency token: a
 * retried trigger that reuses the same token charges once and starts one run.
 * Omitting it makes each call a distinct trigger (the server mints a token).
 */
export const TriggerScheduledTaskRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    triggerId: z.string().min(1).max(128).optional(),
  }),
);

export type TriggerScheduledTaskRequest = z.infer<typeof TriggerScheduledTaskRequest>;
