import { z } from "zod";
import * as primitives from "../primitives";
import { AgentConfigRequest } from "../agent-config/config";
import { BundledSkillSelection } from "../bundled-skills";
import { McpConnectionAccountSelections } from "../connections/mcp-accounts";
import { defineSchema } from "../define-schema";
import { ResourceRef } from "../files/resources";
import { GoalSpec } from "../goals/goals";
import { Permission } from "../permissions";
import { ReasoningEffort } from "../reasoning-effort";
import { SandboxBackend } from "../sandbox/backends";
import { NestedAgentDepthValue } from "../session-topology-primitives";
import { SessionAgentAccess, SessionMemoryScope } from "../sessions/authorization";
import { SESSION_MCP_SERVERS_MAX, SessionMcpServerInput } from "../sessions/mcp-servers";
import { INLINE_SKILLS_MAX, SKILL_MAX_FILES, SKILL_MAX_FILE_BYTES } from "../skill-files";
import { FirstPartyMcpToolName } from "../tools/first-party-tools";
import { SessionExcludedMcpServerIds, ToolRef } from "../tools/tool-refs";
import { IncidentTelemetryExecutionClass, IncidentTelemetryPreflight } from "./incident-telemetry";
import { KnowledgeSourceSyncAction } from "./schedule";

/**
 * Canonical UTF-8 ingress limits for newly written scheduled execution truth.
 * They bound create/update requests and freshly accepted occurrence snapshots;
 * already-stored tasks are read back through the unbounded storage shape so a
 * legacy row can never become unreadable or undispatchable by a later cap.
 * Inline `agentConfig.skills` are outside these byte caps: they are bounded by
 * the Skill limits, exactly as on session create (see ScheduledTaskSkill).
 */
export const SCHEDULED_TASK_NAME_MAX_BYTES = 512;

export const SCHEDULED_TASK_PROMPT_MAX_BYTES = 64 * 1024;

export const SCHEDULED_TASK_METADATA_MAX_BYTES = 32 * 1024;

export const SCHEDULED_TASK_AGENT_CONFIG_MAX_BYTES = 128 * 1024;

export const SCHEDULED_TASK_ACCEPTED_EXECUTION_MAX_BYTES = 512 * 1024;

/**
 * A scheduled occurrence is delivered as one durable internal update whose
 * payload (`scheduled_occurrence` text + resources + tools + ids) must fit the
 * canonical internal-update bound. Bounding it here at ingress means every
 * stored task that passed validation can also be delivered.
 */
export const SCHEDULED_TASK_OCCURRENCE_PAYLOAD_MAX_BYTES = 64 * 1024;

/**
 * Ingress reserves headroom below that bound for what the worker adds to the
 * delivered payload (the first-party `opengeni` MCP tool ref and real ids), so
 * a request that passes validation can always be delivered.
 */
export const SCHEDULED_TASK_OCCURRENCE_PAYLOAD_INGRESS_HEADROOM_BYTES = 1024;

export const SCHEDULED_TASK_PRODUCER_KEY_MAX_BYTES = 512;

export const SCHEDULED_TASK_RESOURCE_MAX_COUNT = 100;

export const SCHEDULED_TASK_TOOL_MAX_COUNT = 128;

const scheduledTaskUtf8Encoder = new TextEncoder();

function scheduledTaskUtf8Bytes(value: string): number {
  return scheduledTaskUtf8Encoder.encode(value).byteLength;
}

export function scheduledTaskJsonUtf8Bytes(value: unknown): number {
  try {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? Number.POSITIVE_INFINITY : scheduledTaskUtf8Bytes(encoded);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * An agent config without its inline Skills, for the byte caps. A chat the
 * task starts takes the same Skills a session create does, so they are bounded
 * by the Skill limits rather than by the size of the rest of the config.
 */
export function scheduledTaskAgentConfigWithoutSkills(agentConfig: unknown): unknown {
  if (!agentConfig || typeof agentConfig !== "object" || Array.isArray(agentConfig)) {
    return agentConfig;
  }
  const { skills: _skills, ...rest } = agentConfig as Record<string, unknown>;
  return rest;
}

/**
 * UTF-8 size of the exact `scheduled_occurrence` internal-update payload the
 * worker delivers for one occurrence of this agent config (ids use fixed-width
 * placeholder UUIDs). Shared by ingress validation and worker admission.
 */
export function scheduledOccurrencePayloadUtf8Bytes(agentConfig: {
  prompt: string;
  resources?: readonly unknown[] | undefined;
  tools?: readonly unknown[] | undefined;
}): number {
  const placeholder = "00000000-0000-4000-8000-000000000000";
  return scheduledTaskJsonUtf8Bytes({
    type: "scheduled_occurrence",
    text: agentConfig.prompt,
    scheduledTaskId: placeholder,
    scheduledTaskRunId: placeholder,
    ...(agentConfig.resources?.length ? { resources: agentConfig.resources } : {}),
    ...(agentConfig.tools?.length ? { tools: agentConfig.tools } : {}),
  });
}

function scheduledTaskBoundedJsonObject(maxBytes: number, label: string) {
  return z.record(primitives.string, z.unknown()).superRefine((value, context) => {
    if (scheduledTaskJsonUtf8Bytes(value) > maxBytes) {
      context.addIssue({
        code: "custom",
        message: `${label} exceeds ${maxBytes} UTF-8 bytes`,
      });
    }
  });
}

export function scheduledTaskBoundedString(maxBytes: number, label: string) {
  return primitives.nonEmptyString.superRefine((value, context) => {
    if (scheduledTaskUtf8Bytes(value) > maxBytes) {
      context.addIssue({
        code: "custom",
        message: `${label} exceeds ${maxBytes} UTF-8 bytes`,
      });
    }
  });
}

/** Ingress-bounded task name for create/update requests. */
export const ScheduledTaskNameInput = /* @__PURE__ */ scheduledTaskBoundedString(
  SCHEDULED_TASK_NAME_MAX_BYTES,
  "scheduled task name",
);

/** Ingress-bounded task metadata for create/update requests. */
export const ScheduledTaskMetadataInput = /* @__PURE__ */ scheduledTaskBoundedJsonObject(
  SCHEDULED_TASK_METADATA_MAX_BYTES,
  "scheduled task metadata",
);

/**
 * Task metadata the server writes when an automation's agent changes while it
 * has its own chat: that chat stays with the agent it began with, so the next
 * run starts a new chat with the new agent. The value is `{ sessionId,
 * agentId, changedAt }`: the previous chat, its agent (null: none) and when.
 */
export const SCHEDULED_TASK_AGENT_CHAT_CHANGE_METADATA_KEY = "_opengeniAgentChatChange";

/** A Slack public or private channel ID. Direct messages are not destinations. */
export const ScheduledTaskSlackChannelId = /* @__PURE__ */ defineSchema(() =>
  primitives.string.regex(/^[CG][A-Z0-9]{2,63}$/, "must be a Slack channel ID such as C0123456789"),
);

/**
 * The only first-party tools that post as the Opengeni bot. A generated
 * session receives them only when a person chose its task's Slack channel,
 * and they refuse every other destination.
 */
export const SCHEDULED_SLACK_BOT_POSTING_TOOLS = [
  "slack_bot_prepare_message",
  "slack_bot_send_prepared_message",
] as const satisfies readonly FirstPartyMcpToolName[];

export const SCHEDULED_TASK_APPROVAL_TIMEOUT_MIN_SECONDS = 60;

export const SCHEDULED_TASK_APPROVAL_TIMEOUT_MAX_SECONDS = 30 * 24 * 60 * 60;

/**
 * A schedule that follows the workspace's default connectors at each run,
 * the way a new chat does. Connectors a person turned off stay off.
 */
export const ScheduledTaskToolPolicy = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      mode: z.literal("workspace_default"),
      excludedMcpServerIds: SessionExcludedMcpServerIds,
    })
    .strict(),
);

export type ScheduledTaskToolPolicy = z.infer<typeof ScheduledTaskToolPolicy>;

function scheduledTaskAgentConfigShape(bounded: boolean) {
  const machineTarget = z
    .object({
      targetSandboxId: primitives.uuid,
      workingDir: bounded
        ? primitives.string.trim().min(1).max(4096).optional()
        : z.string().min(1).optional(),
    })
    .strict();
  return {
    /**
     * The workspace agent each run's chat is with (an agent's "Starts when"):
     * it runs with that agent's Instructions, Memory and Can use. Checked
     * against the task owner's access when the task is saved and at each
     * run. An existing chat must be bound to the agent; the automation's own
     * chat is replaced when the agent changes.
     */
    agentId: primitives.uuid.optional(),
    bundledSkillIds: BundledSkillSelection.optional(),
    /** @deprecated Integration Knowledge sync was removed; a request carrying it returns 410. */
    knowledgeSource: KnowledgeSourceSyncAction.optional(),
    prompt: bounded
      ? scheduledTaskBoundedString(SCHEDULED_TASK_PROMPT_MAX_BYTES, "scheduled task prompt")
      : primitives.nonEmptyString,
    resources: bounded
      ? z.array(ResourceRef).max(SCHEDULED_TASK_RESOURCE_MAX_COUNT).default([])
      : z.array(ResourceRef).default([]),
    tools: bounded
      ? z
          .array(ToolRef)
          .max(SCHEDULED_TASK_TOOL_MAX_COUNT - 1)
          .default([])
      : z.array(ToolRef).default([]),
    /**
     * How a schedule that starts its own session chooses connectors.
     * `workspace_default`: every run gets the workspace's default connectors
     * as they are when it starts (except `excludedMcpServerIds`), like a new
     * chat, plus the tools listed in `tools`. Absent: runs get exactly
     * `tools`. A schedule that posts into an existing chat never has it; that
     * chat supplies its connectors.
     */
    toolPolicy: ScheduledTaskToolPolicy.optional(),
    metadata: bounded
      ? ScheduledTaskMetadataInput.default({})
      : z.record(primitives.string, z.unknown()).default({}),
    // Explicit workspace-shared Opengeni Slack bot binding for scheduled runs.
    // The worker copies this non-secret pointer into session metadata; the
    // first-party Slack tools never fall back to a personal hosted-MCP grant.
    slackBotConnectionId: primitives.optionalUuid,
    // The one Slack channel this task's runs may post to as the Opengeni bot.
    // Only a person chooses it (never an agent attempt); it requires
    // slackBotConnectionId and is read from the task at every post.
    slackBotChannelId: ScheduledTaskSlackChannelId.optional(),
    model: bounded
      ? scheduledTaskBoundedString(512, "scheduled task model").optional()
      : z.string().min(1).optional(),
    reasoningEffort: ReasoningEffort.optional(),
    sandboxBackend: SandboxBackend.optional(),
    // Resolve once when a new run chat is accepted; recovery keeps that exact target.
    executionTarget: z.literal("workspace_default").optional(),
    // Connected Machines are a concrete execution target, not a generic
    // sandbox backend. Persist the exact machine + optional cwd so every
    // generated session can seed its active route before its first turn.
    machineTarget: machineTarget.optional(),
    goal: GoalSpec.optional(),
    // Incident telemetry is the only special execution class. Omission keeps
    // every existing task on the byte-compatible ordinary dispatch path.
    executionClass: IncidentTelemetryExecutionClass.optional(),
    incidentTelemetryPreflight: IncidentTelemetryPreflight.optional(),
    // Durable task override. Scheduled dispatch is trusted to preserve this
    // snapshot even if the workspace/deployment policy narrows later.
    maxNestedAgentDepth: NestedAgentDepthValue.optional(),
    // How long a run's own turn may wait on a person (a tool approval or a
    // structured question) before the scheduler answers for it: approvals are
    // rejected and questions skipped, as a labelled system decision. Frozen in
    // each run's accepted execution. Omitted: wait indefinitely.
    approvalTimeoutSeconds: z
      .number()
      .int()
      .min(SCHEDULED_TASK_APPROVAL_TIMEOUT_MIN_SECONDS)
      .max(SCHEDULED_TASK_APPROVAL_TIMEOUT_MAX_SECONDS)
      .optional(),
    // Whether the chats this task starts run unattended (no person answers
    // during the run). Omitted: unattended by default, unless
    // approvalTimeoutSeconds is set (see scheduledTaskRunUnattendedSetting).
    // Runs posted into an existing chat follow that chat.
    unattended: primitives.optionalBoolean,
    // Agent configuration for every generated session; resolved at dispatch
    // (the whole-row execution digest covers it). Omitted keeps legacy.
    agent: AgentConfigRequest.optional(),
    /**
     * Remote MCP servers attached to each chat the task starts, as on session
     * create. Static headers are not stored: credentials come from the
     * workspace credential provider or `connectionRef`.
     */
    mcpServers: z.array(ScheduledTaskMcpServer).max(SESSION_MCP_SERVERS_MAX).optional(),
    /** Memory, agent reach and inline Skills of each chat the task starts, as on session create. */
    memoryScope: SessionMemoryScope.optional(),
    agentAccess: SessionAgentAccess.optional(),
    // Validated on save like session create Skills (SessionSkills) and stored
    // normalized; only the shape is declared here so Skill YAML validation
    // stays out of browser bundles, like UpdateSessionSkillsRequest.
    skills: z.array(ScheduledTaskSkill).max(INLINE_SKILLS_MAX).optional(),
  };
}

/** A session-create MCP server without static headers, for chats a task starts. */
export const ScheduledTaskMcpServer = /* @__PURE__ */ defineSchema(() =>
  SessionMcpServerInput.omit({ headers: true }).strict(),
);

export type ScheduledTaskMcpServer = z.infer<typeof ScheduledTaskMcpServer>;

/**
 * An inline Skill for each chat a task starts, in the session create Skill
 * shape: files own the metadata (a top-level SKILL.md is required), and the
 * full Skill validation runs when the task is saved.
 */
export const ScheduledTaskSkill = /* @__PURE__ */ defineSchema(() =>
  z.object({
    name: z.string().min(1).max(64).optional(),
    description: z.string().min(1).max(1024).optional(),
    activationMode: z.enum(["workspace_managed", "session_selected"]).optional(),
    files: z
      .array(
        z.object({
          path: z.string().min(1).max(512),
          content: primitives.string.max(SKILL_MAX_FILE_BYTES),
        }),
      )
      .min(1)
      .max(SKILL_MAX_FILES),
  }),
);

export type ScheduledTaskSkill = z.infer<typeof ScheduledTaskSkill>;

/** Chat settings that only a chat the task starts can carry. */
const SCHEDULED_TASK_GENERATED_CHAT_FIELDS = [
  "mcpServers",
  "memoryScope",
  "agentAccess",
  "skills",
  "firstPartyMcpTools",
  "firstPartyMcpPermissions",
] as const;

/** Set once when a task is created; see ScheduledTaskAgentConfigInput. */
export const SCHEDULED_TASK_CREATE_ONLY_FIELDS = [
  "firstPartyMcpTools",
  "firstPartyMcpPermissions",
] as const;

export function refineScheduledTaskGeneratedChatFields(
  agentConfig: Partial<Record<(typeof SCHEDULED_TASK_GENERATED_CHAT_FIELDS)[number], unknown>>,
  context: z.RefinementCtx,
): void {
  for (const field of SCHEDULED_TASK_GENERATED_CHAT_FIELDS) {
    if (agentConfig[field] === undefined) continue;
    context.addIssue({
      code: "custom",
      path: ["agentConfig", field],
      message: `${field} cannot be used with an existing-session target; that chat keeps its own`,
    });
  }
}

function refineScheduledTaskAgentConfig(
  value: { executionClass?: unknown; incidentTelemetryPreflight?: unknown },
  context: z.RefinementCtx,
): void {
  if (value.executionClass === "incident_telemetry" && !value.incidentTelemetryPreflight) {
    context.addIssue({
      code: "custom",
      path: ["incidentTelemetryPreflight"],
      message: "incident telemetry tasks require incidentTelemetryPreflight",
    });
  }
  if (value.executionClass !== "incident_telemetry" && value.incidentTelemetryPreflight) {
    context.addIssue({
      code: "custom",
      path: ["executionClass"],
      message: "incidentTelemetryPreflight requires executionClass=incident_telemetry",
    });
  }
}

/** Storage/projection shape. Deliberately unbounded so stored rows always parse. */
export const ScheduledTaskAgentConfig = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object(scheduledTaskAgentConfigShape(false))
    .extend({
      /**
       * Connector accounts a person explicitly pinned for a schedule that starts
       * its own session. Each pinned pair narrows its connector to exactly those
       * accounts; every other connector follows the owner's current accounts at
       * each run. Never derived from what a run resolved, and never set on a
       * schedule that posts into an existing chat (that chat supplies its
       * connectors and the owner's live accounts).
       */
      pinnedAccounts: McpConnectionAccountSelections.optional(),
      /**
       * Skip an occurrence instead of running without a connector whose pinned
       * account can no longer be used. Omitted: the run continues without that
       * connector and the owner is told.
       */
      pinnedAccountsRequired: z.literal(true).optional(),
    })
    .superRefine(refineScheduledTaskAgentConfig),
);

export type ScheduledTaskAgentConfig = z.infer<typeof ScheduledTaskAgentConfig>;

/** Ingress-bounded agent config for create/update requests. */
export const ScheduledTaskAgentConfigInput = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      ...scheduledTaskAgentConfigShape(true),
      /**
       * Opengeni tools and permissions of each chat the task starts, as on
       * session create. Set once at creation and kept as the task's creator
       * selection, never in its stored agentConfig. Omitted: an agent's task
       * keeps its own chat's selection and any other task follows the
       * defaults. Permissions must be held by the creating credential.
       */
      firstPartyMcpTools: z.array(FirstPartyMcpToolName).optional(),
      firstPartyMcpPermissions: z.array(Permission).min(1).optional(),
    })
    .superRefine((value, context) => {
      if (value.executionTarget && (value.machineTarget || value.sandboxBackend !== undefined)) {
        context.addIssue({
          code: "custom",
          path: ["executionTarget"],
          message: "workspace_default cannot be combined with machineTarget or sandboxBackend",
        });
      }
      if (value.machineTarget && value.sandboxBackend !== undefined) {
        context.addIssue({
          code: "custom",
          path: ["machineTarget"],
          message: "machineTarget cannot be combined with sandboxBackend",
        });
      }
      if (value.sandboxBackend === "selfhosted") {
        context.addIssue({
          code: "custom",
          path: ["sandboxBackend"],
          message:
            "Omit sandboxBackend and select machineTarget for a separate agent; existing-chat schedules inherit the chat's machine",
        });
      }
      if (
        scheduledTaskJsonUtf8Bytes(scheduledTaskAgentConfigWithoutSkills(value)) >
        SCHEDULED_TASK_AGENT_CONFIG_MAX_BYTES
      ) {
        context.addIssue({
          code: "custom",
          message: `scheduled task agent config exceeds ${SCHEDULED_TASK_AGENT_CONFIG_MAX_BYTES} UTF-8 bytes`,
        });
      }
      if (
        scheduledOccurrencePayloadUtf8Bytes(value) >
        SCHEDULED_TASK_OCCURRENCE_PAYLOAD_MAX_BYTES -
          SCHEDULED_TASK_OCCURRENCE_PAYLOAD_INGRESS_HEADROOM_BYTES
      ) {
        context.addIssue({
          code: "custom",
          message: `scheduled task prompt, resources, and tools exceed the ${SCHEDULED_TASK_OCCURRENCE_PAYLOAD_MAX_BYTES - SCHEDULED_TASK_OCCURRENCE_PAYLOAD_INGRESS_HEADROOM_BYTES} UTF-8 byte occurrence payload`,
        });
      }
      refineScheduledTaskAgentConfig(value, context);
    }),
);

export type ScheduledTaskAgentConfigInput = z.infer<typeof ScheduledTaskAgentConfigInput>;
