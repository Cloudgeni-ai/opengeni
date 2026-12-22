import type { AgentConfigRequest } from "./agents";
import type { McpConnectionAccountSelection } from "./connections";
import type { FirstPartyMcpToolName } from "./first-party-tools";
import type { GoalSpec } from "./goals";
import type { LatencyMode, ReasoningEffort } from "./models";
import type { Permission } from "./permissions";
import type { PersonalResourceAttachmentIntent, ResourceRef } from "./resources";
import type { SandboxBackend } from "./sandbox-capabilities";
import type { SessionVisibility } from "./session-sharing";
import type { SessionMcpCredentialUpdateInput, ToolRef } from "./session-tools";
import type { DraftTimelineAnnotation } from "./session-turns";
import type { WorkspaceDefaultExecutionTarget } from "./workspaces";

export type ComposerDraft = {
  revision: number;
  text: string;
  annotations?: DraftTimelineAnnotation[] | undefined;
  resources: ResourceRef[];
  model: string;
  reasoningEffort: ReasoningEffort;
  latencyMode: LatencyMode;
  /**
   * True when the draft has no model choice of its own: `model`,
   * `reasoningEffort` and `latencyMode` are then the chat's current settings
   * and follow every later change to them (for example by the agent). Send a
   * model with this draft only after the person picks one. Absent from
   * servers that predate it, which means false.
   */
  policyFollowsSession?: boolean | undefined;
  sourceTurnId: string | null;
  sourceTurnVersion: number | null;
  updatedAt: string | null;
};

export type NewSessionDraftOptions = {
  agentLearning?: import("@opengeni/contracts").AgentLearningOverrides | undefined;
  excludedMcpServerIds?: string[] | undefined;
  visibility?: SessionVisibility | undefined;
  sandboxBackend?: SandboxBackend | undefined;
  targetSandboxId?: string | undefined;
  workingDir?: string | undefined;
  rigId?: string | undefined;
  goal?: GoalSpec | undefined;
  firstPartyMcpPermissions?: Permission[] | undefined;
  firstPartyMcpTools?: FirstPartyMcpToolName[] | undefined;
  agent?: AgentConfigRequest | undefined;
};

export type NewSessionSelectionHistory = {
  /** Most-recently used project first. Null channelId is the Default project. */
  projects: Array<{
    channelId: string | null;
    /** Null means the managed sandbox was used most recently in this project. */
    targetSandboxId: string | null;
    /** Most-recently used machine in this project first. */
    machines: Array<{ sandboxId: string; workingDir: string | null }>;
  }>;
};

export type NewSessionDraft = {
  revision: number;
  text: string;
  resources: ResourceRef[];
  tools: ToolRef[];
  /** False inherits the workspace-default MCP policy; true preserves an explicit array. */
  toolsProvided: boolean;
  model: string;
  reasoningEffort: ReasoningEffort;
  latencyMode: LatencyMode;
  /**
   * True when the person chose this model policy; false follows the resolved
   * default for new chats. Absent from older servers.
   */
  modelProvided?: boolean | undefined;
  /** Absent on legacy drafts; null records an explicit Default-project selection. */
  selectedProjectChannelId?: string | null | undefined;
  options: NewSessionDraftOptions;
  selectionHistory: NewSessionSelectionHistory;
  /**
   * Read-only: the caller's own default placement for new chats ("Your default
   * machine") when usable now. A fresh form starts on it ahead of the
   * workspace default. Older servers omit it.
   */
  memberDefaultExecutionTarget?: WorkspaceDefaultExecutionTarget | null | undefined;
  updatedAt: string | null;
};

export type SaveComposerDraftRequest = Omit<
  ComposerDraft,
  | "revision"
  | "sourceTurnId"
  | "sourceTurnVersion"
  | "updatedAt"
  | "policyFollowsSession"
  | "model"
  | "reasoningEffort"
  | "latencyMode"
> & {
  expectedRevision: number;
  /**
   * The person's pick in the composer. Omit all three to keep (or return)
   * the draft to the chat's own settings, so it follows later changes.
   */
  model?: string | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
  latencyMode?: LatencyMode | undefined;
};

export type SubmitComposerDraftRequest = Omit<SaveComposerDraftRequest, "expectedRevision"> & {
  expectedDraftRevision: number;
  clientEventId: string;
  /**
   * `steer_or_send` lets the server steer while a turn runs (or is about to
   * start) and otherwise send; see `steerMessage`. `routing` in the
   * response says which it chose.
   */
  delivery: "send" | "steer" | "steer_or_send";
  controlEtag?: string;
  modelContext?: string;
  /** IANA time zone of the sender; see `UserMessageEventInput`. */
  timeZone?: string;
  /** Dictations this message was spoken as; see `UserMessageEventInput`. */
  dictationRecordingIds?: string[];
  mcpCredentialUpdates?: SessionMcpCredentialUpdateInput[];
  connectionAccounts?: McpConnectionAccountSelection[];
  personalResourceAttachment?: PersonalResourceAttachmentIntent;
};

export type SaveNewSessionDraftRequest = Omit<
  NewSessionDraft,
  "revision" | "selectionHistory" | "updatedAt" | "memberDefaultExecutionTarget"
> & {
  expectedRevision: number;
};
