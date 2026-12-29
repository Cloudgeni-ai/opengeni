import { z } from "zod";
import * as primitives from "../primitives";
import { WorkspaceAgentDefaults } from "../agent-config/config";
import { defineSchema } from "../define-schema";
import { WorkspaceDefaultExecutionTarget } from "../machines/default-target";
import { WorkspaceModelCompactionThresholdsPatch } from "../models/compaction-thresholds";
import { WorkspaceRecordingSettings } from "../recordings";
import { NestedAgentDepthValue } from "../session-topology-primitives";
import {
  DEFAULT_WORKSPACE_SLACK_ORCHESTRATION_NOTICE_SETTINGS,
  DEFAULT_WORKSPACE_SLACK_REACTION_SUMMON_SETTINGS,
  type ResolvedWorkspaceSlackOrchestrationNoticeSettings,
  WorkspaceSlackOrchestrationNoticeSettings,
  WorkspaceSlackReactionSummonSettings,
} from "../slack/workspace-settings";
import { SessionRealtimeModel, WorkspaceRealtimeVoicePatch } from "../voice/realtime-settings";
import { WorkspaceTranscriptionPolicy, WorkspaceVoiceInputSettings } from "../voice/transcription";
import {
  CodexCompactionMode,
  EarlierTurnToolOutputMode,
  WorkspaceBusySend,
  WorkspaceMemoryPromptMode,
} from "./preferences";
import {
  WorkspaceSessionDefaults,
  WorkspaceSessionToolDefaults,
  WorkspaceSessionToolDefaultsPatch,
} from "./session-defaults";

// Validates the KNOWN keys of workspaces.settings; passthrough keeps unknown
// (future) keys rather than stripping them. memoryEnabled defaults on and the
// Memory V1 prompt mode is always retrieval-only composition;
// voiceInput defaults to enabled when the deployment has a provider.
export const WorkspaceDefaultSandboxImage = /* @__PURE__ */ defineSchema(() =>
  primitives.string
    .trim()
    .min(1)
    .max(512)
    .regex(/^[^\s]+$/, "image reference must not contain whitespace"),
);

/** The most days any deployment or workspace can let a chat stay idle. */
export const SESSION_ARCHIVE_IDLE_DAYS_MAX = 3650;

/** Whole days a chat may be idle before it is archived. */
export const WorkspaceSessionArchiveIdleDays = /* @__PURE__ */ defineSchema(() =>
  z.number().int().min(1).max(SESSION_ARCHIVE_IDLE_DAYS_MAX),
);

export const WorkspaceSettingsSchema = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      memoryEnabled: primitives.optionalBoolean,
      memoryPromptMode: WorkspaceMemoryPromptMode.optional(),
      // Null (written by no current release) reads as unset, never as a bad bag.
      sessionDefaults: WorkspaceSessionDefaults.nullable().optional(),
      sessionToolDefaults: WorkspaceSessionToolDefaults.optional(),
      /** Preferred workspace voice-input toggle. */
      voiceInput: WorkspaceVoiceInputSettings.optional(),
      /**
       * @deprecated Legacy host-adapter policy. Read for compatibility; new writes
       * should use `voiceInput`.
       */
      transcription: WorkspaceTranscriptionPolicy.optional(),
      // null clears the workspace override and falls back to the persisted
      // deployment policy. The database boundary validates the same range.
      maxNestedAgentDepth: NestedAgentDepthValue.nullable().optional(),
      // Default compaction strategy for NEW Codex sessions created in this
      // workspace. Absent ⇒ remote_v2. Non-Codex sessions always freeze portable.
      codexCompactionDefault: CodexCompactionMode.optional(),
      // Read leniently; each exact-model preference is resolved independently.
      modelCompactionThresholds: z.unknown().optional(),
      // Deprecated and ignored: chats always keep every earlier turn's tool
      // output. A stored value is left as is and read leniently so it never
      // fails the bag.
      earlierTurnToolOutput: EarlierTurnToolOutputMode.nullable().optional().catch(undefined),
      // Whether agents may expose and invoke the built-in structured human-input
      // tool. Absent preserves the historical enabled behavior.
      agentHumanInputEnabled: primitives.optionalBoolean,
      // Whether agents may post decision cards (docs/decision-cards.md).
      // Absent is off.
      decisionCardsEnabled: primitives.optionalBoolean,
      // Whether agents may give each other tasks (docs/design/agent-tasks.md).
      // Absent is off.
      agentTasksEnabled: primitives.optionalBoolean,
      // With tasks on, the top-level chats that have them, with every chat under
      // them. Absent or null is every chat.
      agentTasksChats: z.array(z.string().uuid()).max(500).nullable().optional(),
      // Whether agents get the Jev-backed `code_search` tool. Absent or null
      // follows the deployment default; the deployment can always keep it off.
      codeSearchEnabled: z.boolean().nullable().optional(),
      // Whether a live voice is muted when the caller asks it to be quiet while it
      // speaks. Absent or null follows the deployment default; the deployment can
      // always keep it off.
      voiceSpokenStopEnabled: z.boolean().nullable().optional(),
      // Optional Slack reaction invocation. Absent/invalid fails closed to the
      // disabled default via resolveWorkspaceSlackReactionSummonSettings.
      slackReactionSummon: WorkspaceSlackReactionSummonSettings.optional(),
      // Optional Slack orchestration notices (blocked child worker, paused goal).
      // BOTH DEFAULT OFF: absent, malformed, or partially invalid settings fail
      // closed to disabled via resolveWorkspaceSlackOrchestrationNoticeSettings,
      // because an unsolicited Slack post is worse than a missed one.
      slackOrchestrationNotices: WorkspaceSlackOrchestrationNoticeSettings.optional(),
      // Sandbox image for new managed boxes in this workspace. Only images on the
      // deployment's OPENGENI_SANDBOX_IMAGE_ALLOWLIST are accepted; absent or
      // null uses the deployment image.
      defaultSandboxImage: WorkspaceDefaultSandboxImage.nullable().optional(),
      defaultExecutionTarget: WorkspaceDefaultExecutionTarget.nullable().optional(),
      // Agent configuration defaults for new sessions ("Defaults for new
      // sessions"). Validated leniently here and resolved by
      // resolveWorkspaceAgentDefaults, so a value written by a newer release can
      // never fail this bag and revert unrelated settings; writes are strict.
      sessionAgentDefaults: z.unknown().optional(),
      // The workspace credit switch: only an explicit false blocks every model
      // billed in Opengeni credits (current and future); absent allows them.
      // Read leniently so a malformed value never fails the whole bag.
      allowCreditModels: primitives.optionalBoolean.catch(undefined),
      // What an ordinary Send does in the console composer while the agent is
      // working: "queue" (absent) runs it after the current turn, "steer" has
      // the agent read it at its next model step. Read leniently.
      busySend: WorkspaceBusySend.optional().catch(undefined),
      // Realtime voice settings by realtime model id. Read leniently per model
      // through resolveWorkspaceRealtimeVoiceSettings.
      realtimeVoice: z.record(primitives.string, z.unknown()).optional().catch(undefined),
      // The workspace's default realtime voice model; null or absent follows
      // the organization. Read leniently.
      realtimeDefaultModel: z.string().nullable().optional().catch(undefined),
      // Meeting recording defaults. Read leniently.
      recordings: WorkspaceRecordingSettings.optional().catch(undefined),
      // Days a chat in this workspace may be idle before it is archived. Null
      // or absent follows the deployment's standard. Read leniently through
      // resolveWorkspaceSessionArchiveIdleDays.
      sessionArchiveIdleDays: WorkspaceSessionArchiveIdleDays.nullable()
        .optional()
        .catch(undefined),
    })
    .passthrough(),
);

export type WorkspaceSettings = z.infer<typeof WorkspaceSettingsSchema>;

/** Whether workspace settings allow models billed in Opengeni credits. */
export function workspaceSettingsAllowCreditModels(settings: unknown): boolean {
  return !(
    settings !== null &&
    typeof settings === "object" &&
    (settings as { allowCreditModels?: unknown }).allowCreditModels === false
  );
}

/** Explicit agent defaults for new sessions, or null when unset/unreadable. */
export function resolveWorkspaceAgentDefaults(settings: unknown): WorkspaceAgentDefaults | null {
  const parsed = WorkspaceSettingsSchema.safeParse(settings ?? {});
  if (!parsed.success || parsed.data.sessionAgentDefaults == null) return null;
  const defaults = WorkspaceAgentDefaults.safeParse(parsed.data.sessionAgentDefaults);
  return defaults.success ? defaults.data : null;
}

/** The workspace's own days before an idle chat is archived, or null when it follows the standard. */
export function workspaceOwnSessionArchiveIdleDays(settings: unknown): number | null {
  if (settings === null || typeof settings !== "object") return null;
  const own = WorkspaceSessionArchiveIdleDays.safeParse(
    (settings as { sessionArchiveIdleDays?: unknown }).sessionArchiveIdleDays,
  );
  return own.success ? own.data : null;
}

/**
 * The days a chat in this workspace may be idle before it is archived: the
 * workspace's own choice, never above the deployment's maximum, or else the
 * deployment's standard. The archiver applies the same rule in SQL
 * (opengeni_private.session_archive_candidates, migration 2156). `deployment`
 * is `clientConfig.sessionArchive` or the server's own settings; a server that
 * reports no maximum allows none above its standard.
 */
export function resolveWorkspaceSessionArchiveIdleDays(
  settings: unknown,
  deployment: { idleDays: number; maxIdleDays?: number | undefined },
): number {
  const maximum = Math.max(deployment.idleDays, deployment.maxIdleDays ?? deployment.idleDays);
  return Math.min(workspaceOwnSessionArchiveIdleDays(settings) ?? deployment.idleDays, maximum);
}

/** The workspace sandbox image override, or null for the deployment image. */
export function resolveWorkspaceDefaultSandboxImage(settings: unknown): string | null {
  const parsed = WorkspaceSettingsSchema.safeParse(settings ?? {});
  return parsed.success ? (parsed.data.defaultSandboxImage ?? null) : null;
}

/** Explicit defaults for new chats/schedules, or null for deployment defaults. */
export function resolveWorkspaceSessionDefaults(
  settings: unknown,
): WorkspaceSessionDefaults | null {
  const parsed = WorkspaceSettingsSchema.safeParse(settings ?? {});
  return parsed.success ? (parsed.data.sessionDefaults ?? null) : null;
}

/** Exact capability defaults for new sessions, or null for deployment defaults. */
export function resolveWorkspaceSessionToolDefaults(
  settings: unknown,
): WorkspaceSessionToolDefaults | null {
  const parsed = WorkspaceSettingsSchema.safeParse(settings ?? {});
  return parsed.success ? (parsed.data.sessionToolDefaults ?? null) : null;
}

/** Default Codex compaction mode for new Codex sessions (remote_v2 when unset). */
export function resolveWorkspaceCodexCompactionDefault(settings: unknown): CodexCompactionMode {
  const parsed = WorkspaceSettingsSchema.safeParse(settings ?? {});
  if (!parsed.success) return "remote_v2";
  return parsed.data.codexCompactionDefault ?? "remote_v2";
}

/** Whether agents may request structured human input (enabled when unset). */
export function resolveWorkspaceAgentHumanInputEnabled(settings: unknown): boolean {
  const parsed = WorkspaceSettingsSchema.safeParse(settings ?? {});
  return parsed.success ? parsed.data.agentHumanInputEnabled !== false : true;
}

/** Whether agents may post decision cards in this workspace (off when unset). */
export function resolveWorkspaceDecisionCardsEnabled(settings: unknown): boolean {
  const parsed = WorkspaceSettingsSchema.safeParse(settings ?? {});
  return parsed.success && parsed.data.decisionCardsEnabled === true;
}

/**
 * Which chats of this workspace may give each other tasks: every one, or those under
 * these top-level chats. Off when unset: an empty list.
 */
export function resolveWorkspaceAgentTasksChats(settings: unknown): "all" | string[] {
  const parsed = WorkspaceSettingsSchema.safeParse(settings ?? {});
  if (!parsed.success || parsed.data.agentTasksEnabled !== true) return [];
  return parsed.data.agentTasksChats?.map((id) => id.toLowerCase()) ?? "all";
}

/** Whether the chats under this top-level chat, and it itself, may give each other tasks. */
export function resolveWorkspaceAgentTasksEnabled(
  settings: unknown,
  rootSessionId: string,
): boolean {
  const chats = resolveWorkspaceAgentTasksChats(settings);
  return chats === "all" || chats.includes(rootSessionId);
}

/**
 * Resolve whether voice input is enabled for a workspace.
 *
 * - Prefer `settings.voiceInput.enabled` when present.
 * - Map legacy `settings.transcription.enabled` when voiceInput is absent.
 * - Return `null` when neither is set so callers can default to deployment
 *   availability (enabled when a provider is configured).
 */
export function resolveWorkspaceVoiceInputEnabled(settings: unknown): boolean | null {
  const parsed = WorkspaceSettingsSchema.safeParse(settings ?? {});
  if (!parsed.success) return null;
  if (parsed.data.voiceInput) return parsed.data.voiceInput.enabled;
  if (parsed.data.transcription) return parsed.data.transcription.enabled;
  return null;
}

export function resolveWorkspaceSlackReactionSummonSettings(
  settings: unknown,
): WorkspaceSlackReactionSummonSettings {
  const parsed = WorkspaceSettingsSchema.safeParse(settings ?? {});
  const configured = parsed.success ? parsed.data.slackReactionSummon : undefined;
  if (!configured) {
    return {
      enabled: DEFAULT_WORKSPACE_SLACK_REACTION_SUMMON_SETTINGS.enabled,
      emoji: DEFAULT_WORKSPACE_SLACK_REACTION_SUMMON_SETTINGS.emoji,
      channelPolicy: {
        ...DEFAULT_WORKSPACE_SLACK_REACTION_SUMMON_SETTINGS.channelPolicy,
      },
    };
  }
  return configured.channelPolicy.mode === "allowlist"
    ? {
        ...configured,
        channelPolicy: {
          mode: "allowlist",
          channelIds: [...new Set(configured.channelPolicy.channelIds)],
        },
      }
    : { ...configured, channelPolicy: { mode: "bot_member" } };
}

/**
 * Resolve the two Slack orchestration notice switches, failing closed.
 *
 * Off is the product decision, not a placeholder: the in-app rail and priority
 * feed already surface a blocked child worker and a paused goal, so a missed
 * Slack post costs a delay while an unsolicited one costs the thread's
 * credibility. Absent settings, a settings bag this schema rejects, and a
 * partially invalid notice object therefore all resolve to both disabled -
 * only an explicit `true` on a valid bag turns a notice on.
 */
export function resolveWorkspaceSlackOrchestrationNoticeSettings(
  settings: unknown,
): ResolvedWorkspaceSlackOrchestrationNoticeSettings {
  const parsed = WorkspaceSettingsSchema.safeParse(settings ?? {});
  const configured = parsed.success ? parsed.data.slackOrchestrationNotices : undefined;
  return {
    childRequiresAction:
      configured?.childRequiresAction ??
      DEFAULT_WORKSPACE_SLACK_ORCHESTRATION_NOTICE_SETTINGS.childRequiresAction,
    goalPaused:
      configured?.goalPaused ?? DEFAULT_WORKSPACE_SLACK_ORCHESTRATION_NOTICE_SETTINGS.goalPaused,
  };
}

export function workspaceSlackReactionChannelAllowed(
  settings: WorkspaceSlackReactionSummonSettings,
  channelId: string,
): boolean {
  return (
    settings.channelPolicy.mode === "bot_member" ||
    settings.channelPolicy.channelIds.includes(channelId)
  );
}

// PATCH body for workspace settings: a partial top-level patch that merges into
// the stored bag. Nested voiceInput/transcription updates are full replacements;
// passthrough carries forward-compatible unknown keys.
export const UpdateWorkspaceSettingsRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      memoryEnabled: primitives.optionalBoolean,
      memoryPromptMode: WorkspaceMemoryPromptMode.optional(),
      // null removes the workspace's own default so it follows the organization's.
      sessionDefaults: WorkspaceSessionDefaults.nullable().optional(),
      sessionToolDefaults: WorkspaceSessionToolDefaultsPatch.optional(),
      voiceInput: WorkspaceVoiceInputSettings.optional(),
      /** @deprecated Prefer `voiceInput`. Kept for one compatibility release. */
      transcription: WorkspaceTranscriptionPolicy.optional(),
      maxNestedAgentDepth: NestedAgentDepthValue.nullable().optional(),
      codexCompactionDefault: CodexCompactionMode.optional(),
      modelCompactionThresholds: WorkspaceModelCompactionThresholdsPatch.optional(),
      // Deprecated: accepted (keep, clear or null) and stored, but ignored.
      earlierTurnToolOutput: EarlierTurnToolOutputMode.nullable().optional(),
      agentHumanInputEnabled: primitives.optionalBoolean,
      decisionCardsEnabled: primitives.optionalBoolean,
      agentTasksEnabled: primitives.optionalBoolean,
      // null gives every chat tasks again.
      agentTasksChats: z.array(z.string().uuid()).max(500).nullable().optional(),
      // null returns the workspace to the deployment default.
      codeSearchEnabled: z.boolean().nullable().optional(),
      // null returns the workspace to the deployment default.
      voiceSpokenStopEnabled: z.boolean().nullable().optional(),
      slackReactionSummon: WorkspaceSlackReactionSummonSettings.optional(),
      slackOrchestrationNotices: WorkspaceSlackOrchestrationNoticeSettings.optional(),
      defaultSandboxImage: WorkspaceDefaultSandboxImage.nullable().optional(),
      defaultExecutionTarget: WorkspaceDefaultExecutionTarget.nullable().optional(),
      // Agent defaults for new sessions; null clears them. Their `identity`
      // is accepted but ignored (retired).
      sessionAgentDefaults: WorkspaceAgentDefaults.nullable().optional(),
      // False blocks every model billed in Opengeni credits in this workspace.
      allowCreditModels: primitives.optionalBoolean,
      busySend: WorkspaceBusySend.optional(),
      // Voice settings by realtime model id, merged per model; null removes one.
      realtimeVoice: WorkspaceRealtimeVoicePatch.optional(),
      // Default realtime voice model; null follows the organization again.
      realtimeDefaultModel: SessionRealtimeModel.nullable().optional(),
      // Meeting recording defaults, replaced as a whole.
      recordings: WorkspaceRecordingSettings.optional(),
      // Days before an idle chat is archived, at most the deployment's maximum
      // (`clientConfig.sessionArchive.maxIdleDays`, 422 above it); null follows
      // the deployment's standard again.
      sessionArchiveIdleDays: WorkspaceSessionArchiveIdleDays.nullable().optional(),
    })
    .passthrough(),
);

export type UpdateWorkspaceSettingsRequest = z.infer<typeof UpdateWorkspaceSettingsRequest>;

/**
 * What an idle time would mean for the workspace's chats now
 * (`GET /v1/workspaces/:workspaceId/session-archive-preview?idleDays=`): how
 * many live chats have already been idle that long, so the archiver would take
 * them soon. A close estimate, counted up to a bound: `more` says there are
 * more than `chats`.
 */
export const SessionArchivePreview = /* @__PURE__ */ defineSchema(() =>
  z.object({
    idleDays: WorkspaceSessionArchiveIdleDays,
    chats: z.number().int().nonnegative(),
    more: primitives.boolean,
  }),
);

export type SessionArchivePreview = z.infer<typeof SessionArchivePreview>;

export const SetWorkspaceDefaultRigRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    rigId: primitives.nullableUuid,
  }),
);

export type SetWorkspaceDefaultRigRequest = z.infer<typeof SetWorkspaceDefaultRigRequest>;

// PUT body for the workspace model policy (full replace, not a merge). null (or
// omitted) = unrestricted for that dimension; an EMPTY array is a valid,
// explicit total block. Entries are provider ids / exact model ids as the
// router resolves them (see evaluateWorkspaceModelPolicy).
// `includeNewerModels: true` lets a listed model also allow its newer versions
// on the same route; omitted keeps the saved choice, so a client that predates
// it never turns it off.
// The credit switch is not part of this body: it is the workspace setting
// `allowCreditModels` (PATCH /v1/workspaces/:workspaceId/settings), so a PUT
// never changes it and following the organization's allowlists keeps it.
export const UpdateWorkspaceModelPolicyRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    allowedProviders: z.array(z.string().min(1).max(128)).max(64).nullable().optional(),
    allowedModels: z.array(z.string().min(1).max(256)).max(256).nullable().optional(),
    includeNewerModels: z.boolean().optional(),
  }),
);

export type UpdateWorkspaceModelPolicyRequest = z.infer<typeof UpdateWorkspaceModelPolicyRequest>;

/**
 * A workspace's model allowlists (`allowedProviders`/`allowedModels`) and
 * where they come from: its own saved policy, the organization's list it uses
 * as is, or no restriction at all. `organization` is the organization's list,
 * a ceiling for every workspace: a workspace's own policy only narrows it, so
 * a model runs only when both allow it. The workspace's catalog reports the
 * combined verdict per model (`policyAllowed`, `organizationAllowed`).
 */
export const WorkspaceModelPolicyResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    allowedProviders: z.array(primitives.string).nullable(),
    allowedModels: z.array(primitives.string).nullable(),
    /**
     * Whether a listed model also allows its newer versions on the same route
     * (see `UpdateWorkspaceModelPolicyRequest`). Omitted by older servers.
     */
    includeNewerModels: primitives.optionalBoolean,
    source: z.enum(["workspace", "organization", "none"]),
    organization: z
      .object({
        allowedProviders: z.array(primitives.string).nullable(),
        allowedModels: z.array(primitives.string).nullable(),
        includeNewerModels: primitives.optionalBoolean,
      })
      .nullable(),
    /**
     * The workspace's credit switch (its `allowCreditModels` setting), whichever
     * allowlist it follows. False blocks every model billed in Opengeni credits,
     * including credit models added later.
     */
    allowCreditModels: primitives.boolean,
    /**
     * Whether this deployment bills Opengeni credits. When false nothing
     * spends credits, so the switch blocks nothing and clients hide it.
     * Omitted by older servers.
     */
    creditBilling: primitives.optionalBoolean,
  }),
);

export type WorkspaceModelPolicyResponse = z.infer<typeof WorkspaceModelPolicyResponse>;
