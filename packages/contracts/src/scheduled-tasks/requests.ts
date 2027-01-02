import { z } from "zod";
import * as primitives from "../primitives";
import { SessionVisibility } from "../access/user-resources";
import { AgentLearningOverrides } from "../agent-learning";
import { McpConnectionAccountSelections } from "../connections/mcp-accounts";
import { defineSchema } from "../define-schema";
import { ScheduledTaskEventsInput } from "../event-triggers";
import { VaultPolicy } from "../vaults";
import { rejectingRemovedFields } from "../workspaces/environment-variables";
import {
  type ScheduledTaskAgentConfig,
  ScheduledTaskAgentConfigInput,
  ScheduledTaskMetadataInput,
  ScheduledTaskNameInput,
  refineScheduledTaskGeneratedChatFields,
} from "./agent-config";
import {
  KnowledgeSourceSyncAction,
  ScheduledTaskOverlapPolicy,
  ScheduledTaskRunAs,
  ScheduledTaskRunMode,
  ScheduledTaskScheduleSpec,
  ScheduledTaskStatus,
} from "./schedule";

const CreateAgentScheduledTaskRequest = /* @__PURE__ */ rejectingRemovedFields(
  ["selectedHostMcpDelegations", "connectionAccounts"],
  z
    .object({
      agentLearning: z
        .object({ scope: z.enum(["workspace", "personal"]), settings: AgentLearningOverrides })
        .strict()
        .optional(),
      name: ScheduledTaskNameInput,
      schedule: ScheduledTaskScheduleSpec,
      action: z
        .object({ kind: z.literal("agent_turn") })
        .strict()
        .default({ kind: "agent_turn" }),
      runMode: ScheduledTaskRunMode.default("new_session_per_run"),
      overlapPolicy: ScheduledTaskOverlapPolicy.default("steer"),
      /**
       * With `steer`, for runs that continue a chat: a run also takes over from
       * a turn someone else started, at its next model step.
       */
      steersAnyTurn: z.boolean().optional(),
      targetSessionId: z.string().uuid().nullable().optional(),
      /**
       * Who can see it. Omitted: the workspace, or Only me when one of its event
       * sources is visible only to its owner, such as their mailbox.
       */
      visibility: SessionVisibility.optional(),
      connectionAuthorities: z.never().optional(),
      /**
       * Connector accounts a person pins for a schedule that starts its own
       * session (never an existing-chat schedule, never an agent). Omitted
       * connectors follow the owner's current accounts at each run.
       */
      pinnedAccounts: McpConnectionAccountSelections.optional(),
      /** Skip an occurrence instead of running without an unusable pinned account. */
      pinnedAccountsRequired: primitives.optionalBoolean,

      agentConfig: ScheduledTaskAgentConfigInput,
      status: ScheduledTaskStatus.default("active"),
      /** Vault narrowing for every run; omission adds none. */
      vaultPolicy: VaultPolicy.optional(),
      // The Sandbox Environment each run binds to; its active version is resolved
      // per fire. Omitted resolves once at create, like session create: the
      // workspace default (none for a Connected Machine task), or the target
      // session's own environment for an existing-session task. null means none.
      rigId: z.string().uuid().nullable().optional(),
      metadata: ScheduledTaskMetadataInput.default({}),
      /** Event triggers and the event run policy. Use schedule `{ type: "manual" }` for an event-only automation. */
      events: ScheduledTaskEventsInput.optional(),
      /**
       * Lock the task to its creator: only the same key or signed service
       * identity can later change, run, resume or delete it, and no agent can.
       * A workspace admin can still pause it. Set once at creation.
       */
      creatorLocked: z.boolean().optional(),
      /**
       * `workspace` makes a schedule nobody owns: its runs use only workspace
       * connections and secrets and can't notify anyone. Omitted or
       * `creator`: the person who saves it owns it. Set once at creation.
       */
      runAs: ScheduledTaskRunAs.optional(),
    })
    .superRefine((value, context) => {
      if (value.runMode === "existing_session" && !value.targetSessionId) {
        context.addIssue({
          code: "custom",
          path: ["targetSessionId"],
          message: "targetSessionId is required when runMode=existing_session",
        });
      }
      if (
        value.runMode === "existing_session" &&
        (value.pinnedAccounts !== undefined || value.pinnedAccountsRequired !== undefined)
      ) {
        context.addIssue({
          code: "custom",
          path: ["pinnedAccounts"],
          message:
            "An existing-chat schedule uses that chat's connectors with the owner's current accounts; pin accounts only on a schedule that starts its own session",
        });
      }
      if (value.runMode !== "existing_session" && value.targetSessionId) {
        context.addIssue({
          code: "custom",
          path: ["targetSessionId"],
          message: "targetSessionId requires runMode=existing_session",
        });
      }
      if (value.runMode === "existing_session" && value.agentConfig.goal) {
        context.addIssue({
          code: "custom",
          path: ["agentConfig", "goal"],
          message: "agentConfig.goal cannot be used with an existing-session target",
        });
      }
      if (value.runMode === "existing_session") {
        refineScheduledTaskGeneratedChatFields(value.agentConfig, context);
      }
      if (value.runMode === "existing_session" && value.agentConfig.executionTarget) {
        context.addIssue({
          code: "custom",
          path: ["agentConfig", "executionTarget"],
          message: "executionTarget cannot be used with an existing-session target",
        });
      }
      if (value.runMode === "existing_session" && value.agentConfig.machineTarget) {
        context.addIssue({
          code: "custom",
          path: ["agentConfig", "machineTarget"],
          message: "machineTarget cannot be used with an existing-session target",
        });
      }
    }),
);

const CreateKnowledgeSourceSyncScheduledTaskRequest = /* @__PURE__ */ /* @__PURE__ */ defineSchema(
  () =>
    z
      .object({
        name: primitives.nonEmptyString,
        schedule: ScheduledTaskScheduleSpec,
        action: KnowledgeSourceSyncAction,
        overlapPolicy: z.enum(["skip", "buffer_one"]).default("buffer_one"),
        status: ScheduledTaskStatus.default("active"),
        metadata: z.record(primitives.string, z.unknown()).default({}),
      })
      .strict()
      .transform((value) => ({
        ...value,
        action: { kind: "agent_turn" as const },
        runMode: "new_session_per_run" as const,
        targetSessionId: null,
        // Integration Knowledge sync was removed; core refuses this shape with 410.
        agentConfig: {
          prompt: "Integration Knowledge sync was removed.",
          resources: [],
          tools: [],
          metadata: {},
          knowledgeSource: value.action,
        } satisfies ScheduledTaskAgentConfig as ScheduledTaskAgentConfig,
        rigId: null,
      })),
);

/** Schedule a message in an existing chat, whose execution settings are inherited. */
export const CreateSessionScheduledTaskRequest = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      name: ScheduledTaskNameInput,
      schedule: ScheduledTaskScheduleSpec,
      prompt: ScheduledTaskAgentConfigInput.shape.prompt,
      targetSessionId: primitives.uuid,
      /** As on any schedule when omitted; one posting into an Only me chat is always Only me. */
      visibility: SessionVisibility.optional(),
      runMode: z.literal("existing_session").default("existing_session"),
      overlapPolicy: ScheduledTaskOverlapPolicy.default("steer"),
      /** Also take over from a turn someone else started; see the agent-task request. */
      steersAnyTurn: z.boolean().optional(),
      status: ScheduledTaskStatus.default("active"),
      metadata: ScheduledTaskMetadataInput.default({}),
      /** Event triggers that also post into the chat; `once` makes this a "wake me when". */
      events: ScheduledTaskEventsInput.optional(),
      /** Lock the task to its creator; see the agent-task request. */
      creatorLocked: z.boolean().optional(),
      /** `workspace` makes a schedule nobody owns; see the agent-task request. */
      runAs: ScheduledTaskRunAs.optional(),
    })
    .strict()
    .superRefine((value, context) => {
      const result = ScheduledTaskAgentConfigInput.safeParse({ prompt: value.prompt });
      if (!result.success) for (const issue of result.error.issues) context.addIssue({ ...issue });
    })
    .transform(({ prompt, ...value }) => ({
      ...value,
      action: { kind: "agent_turn" as const },
      agentConfig: {
        prompt,
        resources: [],
        tools: [],
        metadata: {},
      } as ScheduledTaskAgentConfigInput,
      rigId: undefined,
    })),
);

export const CreateScheduledTaskRequest = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.union([
    CreateKnowledgeSourceSyncScheduledTaskRequest,
    CreateAgentScheduledTaskRequest,
    CreateSessionScheduledTaskRequest,
  ]),
);

export type CreateScheduledTaskRequest = z.infer<typeof CreateScheduledTaskRequest>;
