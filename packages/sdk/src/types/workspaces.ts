import type { WorkspaceTranscriptionPolicy } from "../transcription";
import type { WorkspaceAgentDefaults } from "./agents";
import type { FirstPartyMcpToolName } from "./first-party-tools";
import type { ReasoningEffort } from "./models";
import type { Permission } from "./permissions";
import type { RealtimeVoiceSettings, SessionRealtimeModel } from "./realtime";

export type Workspace = {
  id: string;
  accountId: string;
  kind: "personal" | "shared";
  name: string;
  slug: string | null;
  externalSource: string | null;
  externalId: string | null;
  agentInstructions: string | null;
  settings: Record<string, unknown>;
  inferenceControl: {
    timer?: WorkspacePauseTimer | null | undefined;
    serverTime?: string | undefined;
    state: "active" | "paused";
    revision: number;
    reason: string | null;
    changedBy: string | null;
    changedAt: string | null;
  };
  defaultRigId?: string | null;
  createdAt: string;
  updatedAt: string;
};

/**
 * One page of the caller's workspaces, newest first. Pass `nextCursor` back
 * as `cursor` for the next page; null means there are no more.
 */
export type WorkspaceListPage = {
  workspaces: Workspace[];
  nextCursor: string | null;
};

export type WorkspaceListPageOptions = {
  /** Workspaces per page, 1 to 200; the API's default is 100. */
  limit?: number;
  cursor?: string;
};

export type WorkspaceDefaultExecutionTarget =
  | { kind: "managed" }
  | { kind: "machine"; targetSandboxId: string };

/**
 * `GET/PUT /v1/workspaces/:id/my-default-execution-target`: the caller's own
 * placement for the new chats they start in the workspace ("Your default
 * machine"). Null follows the workspace default. `usable` is false when the
 * saved machine is no longer available to them.
 */
export type MemberDefaultExecutionTarget = {
  target: WorkspaceDefaultExecutionTarget | null;
  usable: boolean;
};

export type WorkspaceSettings = {
  /** Exact product-model preferences. Invalid/newer values are ignored per model. */
  modelCompactionThresholds?: unknown;
  memoryEnabled?: boolean | undefined;
  /** Reversible Memory V1 prompt composition rollout. */
  memoryPromptMode?: "legacy_standing" | "retrieval_only" | undefined;
  /** Model policy inherited by new chats and scheduled tasks. */
  sessionDefaults?: WorkspaceSessionDefaults | undefined;
  /** Exact capability selection inherited by new top-level sessions. */
  sessionToolDefaults?: WorkspaceSessionToolDefaults | undefined;
  /** Allowlisted sandbox image for new managed boxes; absent uses the deployment image. */
  defaultSandboxImage?: string | null | undefined;
  /**
   * Days a chat in this workspace may be idle before it is archived; null or
   * absent follows the deployment's standard (`clientConfig.sessionArchive`).
   */
  sessionArchiveIdleDays?: number | null | undefined;
  /** Placement for new chats; null follows the deployment default. */
  defaultExecutionTarget?: WorkspaceDefaultExecutionTarget | null | undefined;
  voiceInput?: WorkspaceVoiceInputSettings | undefined;
  transcription?: WorkspaceTranscriptionPolicy | undefined;
  maxNestedAgentDepth?: number | null | undefined;
  /** Default for new Codex sessions; absent ⇒ remote_v2. */
  codexCompactionDefault?: "remote_v2" | "portable" | undefined;
  /**
   * @deprecated No longer has any effect: chats always keep every earlier
   * turn's tool output.
   */
  earlierTurnToolOutput?: "keep" | "clear" | null | undefined;
  /** Whether agents may invoke the built-in structured human-input tool. */
  agentHumanInputEnabled?: boolean | undefined;
  /** Whether agents may post decision cards; absent is off. */
  decisionCardsEnabled?: boolean | undefined;
  /** Whether agents may give each other tasks; absent is off. */
  agentTasksEnabled?: boolean | undefined;
  /** With tasks on, the top-level chats that have them, with every chat under them; absent or null is every chat. */
  agentTasksChats?: string[] | null | undefined;
  /**
   * What an ordinary Send does in the console composer while the agent is
   * working: `queue` (absent) runs it after the current turn, `steer` has the
   * agent read it at its next model step.
   */
  busySend?: "queue" | "steer" | undefined;
  /** Whether agents get the Jev-backed code_search tool; absent or null follows the deployment. */
  codeSearchEnabled?: boolean | null | undefined;
  /**
   * Whether a live voice is muted when the caller asks it to be quiet while it
   * speaks; absent or null follows the deployment.
   */
  voiceSpokenStopEnabled?: boolean | null | undefined;
  /**
   * Realtime voice settings by realtime model id. Read one model's settings
   * from the realtime model catalog's `workspaceVoiceSettings`.
   */
  realtimeVoice?: Record<string, unknown> | undefined;
  /** The workspace's default realtime voice model; null or absent follows the organization. */
  realtimeDefaultModel?: string | null | undefined;
  slackReactionSummon?: WorkspaceSlackReactionSummonSettings | undefined;
  /** Slack orchestration notices; both default off when absent or invalid. */
  slackOrchestrationNotices?: WorkspaceSlackOrchestrationNoticeSettings | undefined;
  /** False blocks every model billed in Opengeni credits; absent allows them. */
  allowCreditModels?: boolean | undefined;
  [key: string]: unknown;
};

export type WorkspaceSessionDefaults = {
  model: string;
  reasoningEffort: ReasoningEffort;
};

export type WorkspaceSessionToolDefaults = {
  inheritConnectedMcpServers?: boolean | undefined;
  mcpServerIds?: string[];
  firstPartyMcpTools?: FirstPartyMcpToolName[];
};

export type WorkspaceSlackReactionSummonSettings = {
  enabled: boolean;
  emoji: "genie";
  channelPolicy: { mode: "bot_member" } | { mode: "allowlist"; channelIds: string[] };
};

/**
 * Per-workspace switches for the two Slack orchestration notices. Both are off
 * unless the workspace explicitly turned them on.
 */
export type WorkspaceSlackOrchestrationNoticeSettings = {
  /** Post a pointer card when a child worker blocks on input or an approval. */
  childRequiresAction?: boolean | undefined;
  /** Post one line when a goal pauses for budget or the continuation cap. */
  goalPaused?: boolean | undefined;
};

export type VoiceInputProviderId =
  | "azure-mai"
  | "azure-speech"
  | "elevenlabs"
  | "supergrok-subscription"
  | "codex-subscription"
  | "openai"
  | "azure-openai";

export type WorkspaceVoiceInputSettings = {
  enabled: boolean;
  preferredProvider?: VoiceInputProviderId | null | undefined;
  fallbackEnabled?: boolean | undefined;
};

export type UpdateWorkspaceSettingsRequest = {
  /** Independent model patches; null restores that model's default. */
  modelCompactionThresholds?: Record<string, number | null>;
  memoryEnabled?: boolean | undefined;
  memoryPromptMode?: "legacy_standing" | "retrieval_only" | undefined;
  /** null removes the workspace's own default so it follows its organization's. */
  sessionDefaults?: WorkspaceSessionDefaults | null | undefined;
  sessionToolDefaults?:
    | {
        mcpServerIds?: string[] | null;
        firstPartyMcpTools?: FirstPartyMcpToolName[] | null;
        inheritConnectedMcpServers?: boolean | null;
      }
    | undefined;
  voiceInput?: WorkspaceVoiceInputSettings | undefined;
  transcription?: WorkspaceTranscriptionPolicy | undefined;
  maxNestedAgentDepth?: number | null | undefined;
  codexCompactionDefault?: "remote_v2" | "portable" | undefined;
  /** @deprecated Accepted but ignored; chats always keep every earlier turn's tool output. */
  earlierTurnToolOutput?: "keep" | "clear" | null | undefined;
  agentHumanInputEnabled?: boolean | undefined;
  decisionCardsEnabled?: boolean | undefined;
  /** Whether agents may give each other tasks; absent is off. */
  agentTasksEnabled?: boolean | undefined;
  /** With tasks on, the top-level chats that have them, with every chat under them; absent or null is every chat. */
  agentTasksChats?: string[] | null | undefined;
  busySend?: "queue" | "steer" | undefined;
  codeSearchEnabled?: boolean | null | undefined;
  /** null returns the workspace to the deployment default. */
  voiceSpokenStopEnabled?: boolean | null | undefined;
  /**
   * Voice settings by realtime model id, for example
   * `{ "workspace-elevenlabs/eleven_realtime_v1_max": { voice: "<voice id>", language: "no" } }`.
   * Each listed model's settings are replaced; null removes that model's
   * settings; models not listed keep theirs.
   */
  realtimeVoice?: Record<string, RealtimeVoiceSettings | null> | undefined;
  /**
   * The voice model new voice conversations in this workspace start with
   * until the person picks one; null follows the organization again.
   */
  realtimeDefaultModel?: SessionRealtimeModel | null | undefined;
  slackReactionSummon?: WorkspaceSlackReactionSummonSettings | undefined;
  slackOrchestrationNotices?: WorkspaceSlackOrchestrationNoticeSettings | undefined;
  /**
   * Days a chat may be idle before it is archived, from 1 to the deployment's
   * `clientConfig.sessionArchive.maxIdleDays` (422 above it); null follows the
   * deployment's standard.
   */
  sessionArchiveIdleDays?: number | null | undefined;
  /** One of `listWorkspaceSandboxImages().images`, or null for the deployment image. */
  defaultSandboxImage?: string | null | undefined;
  /** Placement for new chats; null follows the deployment default. */
  defaultExecutionTarget?: WorkspaceDefaultExecutionTarget | null | undefined;
  /** Agent defaults for new sessions; null clears. Requires the admission switch. */
  sessionAgentDefaults?: WorkspaceAgentDefaults | null | undefined;
  /**
   * False blocks every model billed in Opengeni credits in this workspace,
   * including ones added later; true allows them again.
   */
  allowCreditModels?: boolean | undefined;
  [key: string]: unknown;
};

/** How many live chats have already been idle for `idleDays` (see `previewSessionArchive`). */
export type SessionArchivePreview = {
  idleDays: number;
  /** A close estimate, counted up to a bound. */
  chats: number;
  /** There are more than `chats`. */
  more: boolean;
};

export type SetWorkspaceDefaultRigRequest = {
  rigId: string | null;
};

export type CreateWorkspaceRequest = {
  accountId?: string | undefined;
  name: string;
  slug?: string | undefined;
  externalSource?: string | undefined;
  externalId?: string | undefined;
  agentInstructions?: string | null | undefined;
};

export type EnsureWorkspaceRequest = {
  /**
   * Owning organization id. An organization API key may omit it and the
   * workspace is created in the key's own organization; every other caller
   * must send it.
   */
  accountId?: string | undefined;
  externalSource: string;
  externalId: string;
  name: string;
  slug?: string | undefined;
  agentInstructions?: string | null | undefined;
};

export type EnsureWorkspaceResponse = {
  workspace: Workspace;
  created: boolean;
};

export type UpdateWorkspaceRequest = {
  name?: string | undefined;
  slug?: string | null | undefined;
  agentInstructions?: string | null | undefined;
};

// A person (or API key) with access to a workspace. `subjectId` is
// `user:<betterAuthUserId>` or `api_key:<id>`; the People surface lists the
// `user:` subjects (api_key subjects belong to the API keys section).
export type WorkspaceMember = {
  subjectId: string;
  subjectLabel: string | null;
  role: string;
  permissions: Permission[];
  createdAt: string;
};

export type ListWorkspaceMembersResponse = {
  members: WorkspaceMember[];
};

export type WorkspaceMemberCandidate = {
  organizationMembershipId: string;
  subjectId: string;
  name: string | null;
  email: string | null;
  organizationRole: "owner" | "admin" | "member";
};

export type ListWorkspaceMemberCandidatesResponse = {
  members: WorkspaceMemberCandidate[];
};

export type AddWorkspaceMemberRequest = {
  organizationMembershipId: string;
  role?: string | undefined;
  permissions: Permission[];
};

export type UpdateWorkspaceMemberRequest = {
  role?: string | undefined;
  permissions: Permission[];
};

export type WorkspacePauseTimer = {
  id: string;
  action: "pause" | "resume";
  dueAt: string;
  pauseForSeconds: number | null;
};

export type WorkspacePauseTimerRequest = {
  action: "set" | "cancel";
  pauseInSeconds?: number | undefined;
  pauseForSeconds?: number | null | undefined;
  clientEventId: string;
  expectedRevision: number;
};
