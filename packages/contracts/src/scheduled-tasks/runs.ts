import { z } from "zod";
import * as primitives from "../primitives";
import { TurnInitiator } from "../access/principals";
import { AGENT_INSTRUCTIONS_MAX_CHARACTERS, ResolvedAgentConfig } from "../agent-config/config";
import { AppSyncRunSummary } from "../app-sync";
import {
  ClaudeProviderAccountAuthoritySnapshotV1,
  WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
} from "../claude-provider-account-authority";
import { ToolAuthNeededReason } from "../connections/credentials-port";
import {
  ConnectionAccountIntent,
  McpConnectionAccountBindings,
  McpPersonalConnectionDelegations,
} from "../connections/mcp-accounts";
import { defineSchema } from "../define-schema";
import { ScheduledTaskRunEventOccurrence } from "../event-triggers";
import { LatencyMode } from "../models/latency";
import { Permission } from "../permissions";
import { ReasoningEffort } from "../reasoning-effort";
import { SandboxBackend, SandboxOs } from "../sandbox/backends";
import { NestedAgentDepthValue } from "../session-topology-primitives";
import { NestedAgentDepthPolicySource } from "../sessions/spawn-depth";
import { FIRST_PARTY_MCP_TOOL_NAMES, FirstPartyMcpToolName } from "../tools/first-party-tools";
import { SessionToolPolicy, ToolRef } from "../tools/tool-refs";
import { CodexCompactionMode } from "../workspaces/preferences";
import { XaiProviderAccountAuthoritySnapshotV1 } from "../xai-provider-account-authority";
import {
  SCHEDULED_TASK_ACCEPTED_EXECUTION_MAX_BYTES,
  SCHEDULED_TASK_TOOL_MAX_COUNT,
  scheduledTaskAgentConfigWithoutSkills,
  scheduledTaskJsonUtf8Bytes,
} from "./agent-config";
import {
  KnowledgeSourceSyncDisabled,
  KnowledgeSourceSyncSubject,
  KnowledgeSourceSyncUuid,
  KnowledgeSourceSyncZeroInteger,
  ScheduledTaskActionKind,
  ScheduledTaskRunStatus,
  ScheduledTaskRunSteerOutcome,
  ScheduledTaskTriggerType,
} from "./schedule";
import {
  SCHEDULED_TASK_ACCESS_CONNECTORS_MAX,
  ScheduledTask,
  ScheduledTaskAccessConnector,
  ScheduledTaskDegradedAccounts,
} from "./tasks";

/**
 * Complete credential-free execution truth accepted for one scheduled agent
 * occurrence. Retries consume this immutable snapshot instead of a mutable
 * scheduled-task head.
 */
export const ScheduledTaskRunAcceptedExecution = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      version: z.literal(1),
      // Historical accepted snapshots predate task ownership. Their execution
      // identity remains the separately frozen causal human, never this default.
      task: ScheduledTask.extend({ ownerSubjectId: z.string().min(1).nullable().default(null) }),
      resolvedModel: primitives.nonEmptyString,
      resolvedReasoningEffort: ReasoningEffort,
      resolvedLatencyMode: LatencyMode,
      /** Secret-safe TurnExecutionPolicyV1 accepted with this occurrence. Kept
       * structurally open here because the canonical policy schema is declared
       * later in this package; consumers must parse it with TurnExecutionPolicyV1. */
      turnExecutionPolicy: z.unknown().optional(),
      resolvedSandboxBackend: SandboxBackend,
      resolvedSandboxOs: SandboxOs,
      // Absent is a historical receipt: recover its task's explicit target.
      // Null is an accepted managed placement, never a request to resolve again.
      resolvedMachineTarget: z
        .object({
          targetSandboxId: primitives.uuid,
          workingDir: z.string().min(1).optional(),
        })
        .strict()
        .nullable()
        .optional(),
      resolvedTools: z.array(ToolRef).max(SCHEDULED_TASK_TOOL_MAX_COUNT),
      resolvedFirstPartyMcpTools: z.array(FirstPartyMcpToolName),
      resolvedFirstPartyMcpPermissions: z.array(Permission),
      /** Agent configuration resolved for generated sessions; absent = legacy. */
      resolvedAgentConfig: ResolvedAgentConfig.optional(),
      /**
       * The generated chat's effective instructions: the `agent.instructions`
       * alias, followed by the bound agent's Memory guidance when it has
       * Memory on. The chat is created with exactly these.
       */
      resolvedAgentInstructions: primitives.nonEmptyString
        .max(AGENT_INSTRUCTIONS_MAX_CHARACTERS)
        .optional(),
      resolvedVariableSet: z
        .object({
          id: primitives.uuid,
          generation: primitives.positiveInteger,
        })
        .strict()
        .nullable(),
      resolvedRig: z
        .object({
          id: primitives.uuid,
          versionId: primitives.uuid,
          defaultVariableSets: z
            .array(
              z
                .object({
                  id: primitives.uuid,
                  generation: primitives.positiveInteger,
                })
                .strict(),
            )
            .max(25),
        })
        .strict()
        .nullable(),
      resolvedSlackBotConnection: z
        .object({
          id: primitives.uuid,
          version: primitives.positiveInteger,
          verifiedInstallVersion: primitives.positiveInteger,
          metadata: z
            .object({
              credentialRole: z.literal("opengeni_slack_bot"),
              credentialLabel: z.literal("OpenGeni Slack bot"),
              slackTeamId: z.string().min(1).max(64),
              slackTeamName: z.string().min(1).max(256),
              botUserId: z.string().min(1).max(64),
              botId: z.string().min(1).max(64),
              botDisplayName: z.enum([
                "Opengeni",
                "Opengeni Staging",
                "OpenGeni",
                "OpenGeni Staging",
              ]),
              verifiedAt: primitives.string.datetime({ offset: true }),
            })
            .passthrough(),
        })
        .strict()
        .nullable(),
      /**
       * The effective policy that an existing or already-materialized reusable
       * session will execute. Generated sessions carry null because their
       * accepted task policy is used to create the session itself.
       * Its model, reasoning effort and latency mode are the chat's settings at
       * admission; the turn runs on the chat's settings when it is created.
       */
      targetSessionExecution: z
        .object({
          sessionId: primitives.uuid,
          visibility: z.enum(["user_private", "workspace_shared"]),
          authorityEpoch: primitives.positiveInteger,
          model: primitives.nonEmptyString,
          reasoningEffort: ReasoningEffort,
          latencyMode: LatencyMode,
          tools: z.array(ToolRef).max(SCHEDULED_TASK_TOOL_MAX_COUNT),
          sandboxBackend: SandboxBackend,
          sandboxOs: SandboxOs,
          firstPartyMcpTools: z.array(FirstPartyMcpToolName),
          // Keep the stored list above for the admission CAS. This independent
          // effective snapshot follows defaults once, never during recovery.
          effectiveFirstPartyMcpTools: z.array(FirstPartyMcpToolName).optional(),
          firstPartyMcpPermissions: z.array(Permission).nullable(),
          toolPolicy: SessionToolPolicy,
          mcpServerIds: z.array(z.string().min(1).max(256)).max(SCHEDULED_TASK_TOOL_MAX_COUNT),
          effectiveMcpServerIds: z
            .array(z.string().min(1).max(256))
            .max(SCHEDULED_TASK_TOOL_MAX_COUNT),
          toolPolicyVersion: primitives.nonnegativeInteger,
          variableSets: z
            .array(
              z
                .object({
                  id: primitives.uuid,
                  generation: primitives.positiveInteger,
                })
                .strict(),
            )
            .max(25)
            .default([]),
          variableSetId: primitives.nullableUuid,
          variableSetGeneration: z.number().int().positive().nullable(),
          rigId: primitives.nullableUuid,
          rigVersionId: primitives.nullableUuid,
          rigDefaultVariableSets: z
            .array(
              z
                .object({
                  id: primitives.uuid,
                  generation: primitives.positiveInteger,
                })
                .strict(),
            )
            .max(25),
          maxNestedAgentDepthOverride: NestedAgentDepthValue.nullable(),
          effectiveMaxNestedAgentDepth: NestedAgentDepthValue,
        })
        .strict()
        .nullable(),
      generatedSessionBinding: z
        .object({
          createIdempotencyKey: z.string().min(1).max(512),
          toolPolicy: SessionToolPolicy.optional(),
          effectiveMaxNestedAgentDepth: NestedAgentDepthValue,
          nestedAgentDepthPolicySource: NestedAgentDepthPolicySource,
          codexCompactionMode: CodexCompactionMode,
        })
        .strict()
        .nullable(),
      personalConnectionDelegations: McpPersonalConnectionDelegations,
      mcpAccountBindings: McpConnectionAccountBindings.nullable().optional(),
      personalResourceAuthoritySubjectId: z.string().min(1).nullable(),
      /** One accepted human principal for every resource-bearing scheduled run. */
      causalHumanSubjectId: z.string().min(1).nullable().default(null),
      /** Exact revision-bound human membership proof; never inferred at execution. */
      causalHumanAuthority: z
        .object({
          subjectId: primitives.nonEmptyString,
          organizationMembershipId: primitives.uuid,
          membershipAuthorizationRevision: primitives.positiveInteger,
        })
        .strict()
        .nullable()
        .default(null),
      xaiProviderAccountAuthoritySnapshot: XaiProviderAccountAuthoritySnapshotV1,
      claudeProviderAccountAuthoritySnapshot: ClaudeProviderAccountAuthoritySnapshotV1.default(
        WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
      ),
      xaiAuthoritySubjectId: z.string().min(1).nullable(),
      claudeAuthoritySubjectId: z.string().min(1).nullable().default(null),
      connectionAuthoritySubjectId: z.string().min(1).nullable(),
      /** Pinned accounts this occurrence could not use; it runs without those connectors. */
      degradedAccounts: ScheduledTaskDegradedAccounts.optional(),
      /**
       * The occurrence's account intent: the owner (or none for a schedule
       * without one) and the pinned accounts it used. Work that continues the
       * occurrence resolves this intent again instead of copying its accounts.
       */
      connectionAccountIntent: ConnectionAccountIntent.nullable().optional(),
      /** Kept inside this field so releases that don't know it still accept the snapshot. */
      triggerInitiator: TurnInitiator.extend({
        limitedCredential: z.literal(true).optional(),
      }),
      agentRunUsageIdempotencyKey: z.string().min(1).max(512).nullable(),
      incidentPreflightRequired: primitives.boolean,
      alertOccurrenceLabels: z.record(primitives.string, primitives.string).nullable(),
    })
    .strict()
    .superRefine((value, context) => {
      // The task's inline Skills are bounded by the Skill limits it was saved
      // under, so a task that passed ingress can always be accepted.
      const measured = {
        ...value,
        task: {
          ...value.task,
          agentConfig: scheduledTaskAgentConfigWithoutSkills(value.task.agentConfig),
        },
      };
      if (scheduledTaskJsonUtf8Bytes(measured) > SCHEDULED_TASK_ACCEPTED_EXECUTION_MAX_BYTES) {
        context.addIssue({
          code: "custom",
          message: `scheduled accepted execution exceeds ${SCHEDULED_TASK_ACCEPTED_EXECUTION_MAX_BYTES} UTF-8 bytes`,
        });
      }
    }),
);

export type ScheduledTaskRunAcceptedExecution = z.infer<typeof ScheduledTaskRunAcceptedExecution>;

export const KnowledgeSourceSyncFailure = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.object({
    externalObjectId: KnowledgeSourceSyncSubject,
    code: z.enum([
      "authority_changed",
      "connection_reconnect_required",
      "provider_unavailable",
      "provider_rejected",
      "provider_payload_invalid",
      "content_unsupported",
      "content_too_large",
      "resource_limit",
      "item_processing_failed",
      "indexing_failed",
      "internal_failure",
    ]),
    retryable: primitives.boolean,
    message: z.string().min(1).max(1000),
  }),
);

export type KnowledgeSourceSyncFailure = z.infer<typeof KnowledgeSourceSyncFailure>;

export const KnowledgeSourceSyncRunSummary = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.object({
    phase: z
      .enum(["queued", "inventory", "transfer", "index", "checkpoint", "completed", "failed"])
      .default("queued"),
    scanned: KnowledgeSourceSyncZeroInteger,
    imported: KnowledgeSourceSyncZeroInteger,
    unchanged: KnowledgeSourceSyncZeroInteger,
    skipped: KnowledgeSourceSyncZeroInteger,
    failed: KnowledgeSourceSyncZeroInteger,
    bytes: KnowledgeSourceSyncZeroInteger,
    providerRequests: KnowledgeSourceSyncZeroInteger,
    elapsedMs: KnowledgeSourceSyncZeroInteger,
    indexed: KnowledgeSourceSyncZeroInteger,
    aclPending: KnowledgeSourceSyncZeroInteger,
    retryable: KnowledgeSourceSyncDisabled,
    limitReached: z
      .enum(["items", "bytes", "file_bytes", "provider_requests", "elapsed_time"])
      .nullable()
      .default(null),
    checkpointed: KnowledgeSourceSyncDisabled,
    reconnectRequired: KnowledgeSourceSyncDisabled,
    failures: z.array(KnowledgeSourceSyncFailure).max(100).default([]),
  }),
);

export type KnowledgeSourceSyncRunSummary = z.infer<typeof KnowledgeSourceSyncRunSummary>;

/**
 * Why the scheduler refused an occurrence before accepting execution. The run
 * carries it with `error` equal to `reason`. `retryable: true` (run status
 * `skipped`) means this occurrence was not run but a later one is admitted
 * normally once the condition clears; `retryable: false` (status `failed`)
 * means every occurrence is refused until the task or a resource it names
 * changes. Known reasons: `scheduled_authority_unavailable`,
 * `machine_target_unavailable`, `machine_enrollment_inactive`,
 * `rig_version_unavailable`, `scheduled_model_unavailable`,
 * `scheduled_target_chat_unavailable` (the chat it runs in, or that chat's
 * sandbox environment, isn't available to the automation's owner),
 * `scheduled_slack_authority_unavailable` (its Slack bot isn't connected)
 * (terminal; `scheduled_model_unavailable` is transient when the task names no
 * model and no model provider is ready) and
 * `insufficient_credits`, `allowance_exhausted`, `monthly_model_cost_limit`, `monthly_agent_run_limit`,
 * `session_usage_limit` (an existing-session task reached its per-task usage
 * limit; admitted again once a person raises or clears it)
 * (transient), and for event runs `chain_limit` (too deep a chain of
 * automations), `duplicate_agent_run` (another automation of the same
 * agent took the delivery) and `owner_only_event` (an event only the
 * automation's owner may see, such as their private meeting, would have run in
 * a chat shared with the workspace). `scheduled_dispatch_exhausted` records a failed
 * occurrence whose dispatch retries have run out; it is `retryable: true`
 * because later occurrences can still start. Readers must tolerate new reasons.
 */
export const ScheduledTaskAdmissionRefusal = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      version: z.literal(1),
      reason: z.string().min(1).max(128),
      retryable: primitives.boolean,
    })
    .strict(),
);

export type ScheduledTaskAdmissionRefusal = z.infer<typeof ScheduledTaskAdmissionRefusal>;

export const ScheduledTaskRunAwaitingHuman = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      since: primitives.string,
      expiresAt: primitives.nullableString,
    })
    .strict(),
);

export type ScheduledTaskRunAwaitingHuman = z.infer<typeof ScheduledTaskRunAwaitingHuman>;

/** Non-secret evidence of a refused connection selection, never execution authority. */
export const ConnectionAccountSelectionDiagnostic = /* @__PURE__ */ /* @__PURE__ */ defineSchema(
  () =>
    z
      .object({
        version: z.literal(1),
        reason: z.enum([
          "selected_account_unavailable",
          "owner_access_unavailable",
          "ambiguous_account",
          "parent_accounts_required",
          "selection_unavailable",
        ]),
        accounts: z.array(
          z
            .object({
              serverId: z.string().min(1).max(256),
              connectionId: primitives.nullableUuid,
              reason: z.enum([
                "connector_unavailable",
                "account_not_visible",
                "account_inactive",
                "account_mismatch",
                "selection_unavailable",
              ]),
            })
            .strict(),
        ),
      })
      .strict(),
);

export type ConnectionAccountSelectionDiagnostic = z.infer<
  typeof ConnectionAccountSelectionDiagnostic
>;

/**
 * A connector a scheduled run could not use: its own scheduled turn recorded a
 * `tool.auth_needed` fact (the run failed closed on a missing connection or
 * personal authority). Derived at read time from durable session events;
 * credential-free.
 */
export const ScheduledTaskRunAccessFailure = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Configured connector id (the account route is folded into its connector). */
      serverId: z.string().min(1).max(256),
      name: z.string().min(1).max(256),
      providerDomain: z.string().min(1).max(512),
      reason: ToolAuthNeededReason,
      /** How many times the run hit this connector and reason. */
      count: primitives.positiveInteger,
      firstOccurredAt: primitives.string,
    })
    .strict(),
);

export type ScheduledTaskRunAccessFailure = z.infer<typeof ScheduledTaskRunAccessFailure>;

export const SCHEDULED_TASK_RUN_ACCESS_FAILURES_MAX = 8;

export const ScheduledTaskRun = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    accountId: primitives.uuid,
    workspaceId: primitives.uuid,
    taskId: primitives.uuid,
    taskAuthorityRevision: z.number().int().positive().nullable().default(null),
    taskExecutionDigest: primitives.string
      .regex(/^[0-9a-f]{64}$/u)
      .nullable()
      .default(null),
    status: ScheduledTaskRunStatus,
    triggerType: ScheduledTaskTriggerType,
    scheduledAt: primitives.nullableString,
    firedAt: primitives.string,
    sessionId: primitives.nullableUuid,
    /** The run worked in a chat that has since been deleted. Absent otherwise. */
    sessionDeleted: z.literal(true).optional(),
    triggerEventId: primitives.nullableUuid,
    actionKind: ScheduledTaskActionKind.default("agent_turn"),
    knowledgeSyncRunId: KnowledgeSourceSyncUuid.nullable().default(null),
    knowledgeSummary: KnowledgeSourceSyncRunSummary.nullable().default(null),
    /** App data sync runs: what the run read and wrote. */
    syncSummary: AppSyncRunSummary.nullable().optional(),
    completedAt: primitives.nullableString.default(null),
    error: primitives.nullableString,
    admissionDiagnostic: ConnectionAccountSelectionDiagnostic.nullable().optional(),
    /**
     * Pinned connector accounts this run could not use. The run went ahead
     * without those connectors; no other account was used in their place.
     * Absent or empty when every pinned account was usable.
     */
    degradedAccounts: ScheduledTaskDegradedAccounts.optional(),
    /** Why the scheduler refused this occurrence before running it (see the schema). */
    admissionRefusal: ScheduledTaskAdmissionRefusal.nullable().optional(),
    /** Event runs only: the trigger and events that caused the run. */
    eventOccurrence: ScheduledTaskRunEventOccurrence.nullable().optional(),
    /** Only for an automation that interrupts its chat: what this run did there. */
    steerOutcome: ScheduledTaskRunSteerOutcome.optional(),
    /**
     * Read-time: this dispatched run's own turn is waiting on a person (a tool
     * approval or structured question) since `since`; `expiresAt` is when the
     * task's approval timeout answers for it (null: waits indefinitely).
     * Absent/null when the run is not waiting.
     */
    awaitingHuman: ScheduledTaskRunAwaitingHuman.nullable().optional(),
    createdAt: primitives.string,
    updatedAt: primitives.string,
    /**
     * Connectors this run could not use. Projected only for a viewer who can act
     * on the task (see `ScheduledTaskPolicyDrift`); absent otherwise.
     */
    accessFailures: z
      .array(ScheduledTaskRunAccessFailure)
      .max(SCHEDULED_TASK_RUN_ACCESS_FAILURES_MAX)
      .optional(),
  }),
);

export type ScheduledTaskRun = z.infer<typeof ScheduledTaskRun>;

/**
 * A schedule that needs its owner's attention because of connector access:
 * - its latest run with a turn failed closed on a connector and no later run
 *   has cleared it (`runId`, `firedAt` and `failures`); and/or
 * - a connector account a person pinned can no longer be used
 *   (`unavailableAccounts`): runs go ahead without that connector, or are
 *   skipped when the schedule requires its pinned accounts. `runId` and
 *   `firedAt` are null when only this applies.
 * At least one of `failures` and `unavailableAccounts` is non-empty. Listed
 * for its owner; a task without an owner is listed only for a key or service
 * that manages schedules.
 */
export const ScheduledTaskAccessAttention = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      taskId: primitives.uuid,
      taskName: primitives.string,
      /** The task head this item was computed against; a new head is a new notice. */
      executionDigest: primitives.string.regex(/^[0-9a-f]{64}$/u),
      runId: primitives.nullableUuid,
      firedAt: primitives.nullableString,
      failures: z.array(ScheduledTaskRunAccessFailure).max(SCHEDULED_TASK_RUN_ACCESS_FAILURES_MAX),
      /** Connectors whose pinned account can no longer be used. */
      unavailableAccounts: z
        .array(ScheduledTaskAccessConnector)
        .max(SCHEDULED_TASK_ACCESS_CONNECTORS_MAX),
      /** The latest run is waiting on a person (approval or question) right now. */
      awaitingHuman: ScheduledTaskRunAwaitingHuman.nullable().default(null),
    })
    .strict()
    .refine(
      (item) =>
        item.failures.length > 0 ||
        item.unavailableAccounts.length > 0 ||
        item.awaitingHuman !== null,
      {
        message:
          "an attention item names a failed connector, an unavailable account, or a run waiting on a person",
      },
    )
    .refine((item) => (item.runId === null) === (item.firedAt === null), {
      message: "runId and firedAt are both set or both null",
    })
    .refine((item) => item.failures.length === 0 || item.runId !== null, {
      message: "a run's access failures name the run",
    }),
);

export type ScheduledTaskAccessAttention = z.infer<typeof ScheduledTaskAccessAttention>;

export const SCHEDULED_TASK_ACCESS_ATTENTION_MAX = 100;

export const ListScheduledTaskAccessAttentionResponse =
  /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
    z
      .object({
        tasks: z.array(ScheduledTaskAccessAttention).max(SCHEDULED_TASK_ACCESS_ATTENTION_MAX),
      })
      .strict(),
  );

export type ListScheduledTaskAccessAttentionResponse = z.infer<
  typeof ListScheduledTaskAccessAttentionResponse
>;

/**
 * Re-freeze a task's connectors, connector accounts and Opengeni tool policy
 * with the calling person's current authority. `executionDigest` is the task
 * head the person reviewed; a changed task is refused with 409.
 */
export const RefreshScheduledTaskAccessRequest = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      executionDigest: primitives.string.regex(/^[0-9a-f]{64}$/u),
      /**
       * Workspace default connectors and Opengeni tools the person chose to keep
       * off this schedule (the drift they dismissed). It only narrows what the
       * refresh adds; it never removes anything the schedule already has.
       */
      leaveOut: z
        .object({
          connectors: z
            .array(z.string().min(1).max(256))
            .max(SCHEDULED_TASK_ACCESS_CONNECTORS_MAX)
            .optional(),
          openGeniTools: z
            .array(FirstPartyMcpToolName)
            .max(FIRST_PARTY_MCP_TOOL_NAMES.length)
            .optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
);

export type RefreshScheduledTaskAccessRequest = z.infer<typeof RefreshScheduledTaskAccessRequest>;
