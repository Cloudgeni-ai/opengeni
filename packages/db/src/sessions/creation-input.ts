import type {
  BundledSkillId,
  ClaudeProviderAccountAuthoritySnapshotV1,
  ConnectionAccountIntent,
  FirstPartyMcpToolName,
  LatencyMode,
  McpConnectionAccountBinding,
  McpPersonalConnectionDelegation,
  Permission,
  PersonalResourceAttachmentIntent,
  ReasoningEffort,
  ResolvedAgentConfig,
  ResourceRef,
  SandboxBackend,
  SandboxOs,
  Session,
  SessionAgentAccess,
  SessionMcpApprovalPolicy,
  SessionMemoryScope,
  SessionScopeSubjectId,
  SessionSkill,
  SessionToolPolicy,
  SessionUnattendedSetting,
  ToolRef,
  TurnInitiator,
  TurnInitiatorContext,
  XaiProviderAccountAuthoritySnapshotV1,
} from "@opengeni/contracts";
import type { CodeSearchDeploymentPolicy } from "@opengeni/contracts/code-search";
import type { Database } from "../database";
import { type SessionCommandActor } from "../session-control/types";
import { assertAgentCommandAuthorityInTransaction } from "../session-control/agent-authority";
import {
  type FrozenTurnInitiator,
  UNATTRIBUTED_LEGACY_INITIATOR,
  frozenInitiatorForCommandActor,
} from "../turn-initiator";
import type { CreateSessionMcpServerInput } from "./mcp-servers";

export type NestedAgentDepthPolicySource = "session" | "workspace" | "deployment" | "default";

export type AgentSessionCreationActor = Extract<SessionCommandActor, { type: "agent_attempt" }>;

export async function frozenSessionCreatorForInsert(
  tx: Database,
  input: {
    workspaceId: string;
    createdBy?: TurnInitiator;
    createdByContext?: TurnInitiatorContext;
    createdByActor?: AgentSessionCreationActor | null;
  },
  read: { privateSubject?: true } = {},
): Promise<FrozenTurnInitiator> {
  if (!input.createdByActor) {
    return {
      initiator: input.createdBy ?? UNATTRIBUTED_LEGACY_INITIATOR,
      context: input.createdByContext ?? {},
    };
  }
  // A first-party worker bearer is minted per request with the exact current
  // turn/attempt. Freeze the creator under the same ownership locks as the
  // session insert so a superseded attempt cannot create a child attributed to
  // its former initiating subject. Session-scoped Codemode credentials remain
  // deliberately renewable and are a separate, non-orchestration surface.
  await assertAgentCommandAuthorityInTransaction(tx, {
    workspaceId: input.workspaceId,
    actor: input.createdByActor,
    targetSessionId: input.createdByActor.sessionId,
    action: "message",
  });
  return await frozenInitiatorForCommandActor(
    tx,
    input.workspaceId,
    input.createdByActor,
    undefined,
    read,
  );
}

export type SessionCreateInput = {
  initialAgentLearning?: import("@opengeni/contracts").AgentLearningOverrides | undefined;
  bundledSkillIds?: BundledSkillId[] | undefined;
  requestedSessionId?: string;
  /** Internal ordinary source-run proof; never accepted from session HTTP input. */
  scheduledSourceRunId?: string;
  /**
   * Internal proof for the built-in meeting summary (recordings.ts); never
   * accepted from session HTTP input. Only me for the meeting's owner when
   * `visibility` is `user_private`.
   */
  meetingSummary?: { recordingId: string; ownerSubjectId: string };
  accountId: string;
  workspaceId: string;
  visibility?: "user_private" | "workspace_shared";
  initialMessage: string;
  initialModelContext?: string | null;
  resources: ResourceRef[];
  skills?: SessionSkill[];
  tools?: ToolRef[];
  toolPolicy?: SessionToolPolicy;
  mcpApprovalPolicies?: Record<string, SessionMcpApprovalPolicy>;
  metadata: Record<string, unknown>;
  createdBy?: TurnInitiator;
  createdByContext?: TurnInitiatorContext;
  createdByActor?: AgentSessionCreationActor | null;
  model: string;
  reasoningEffort: ReasoningEffort;
  latencyMode: LatencyMode;
  sandboxBackend: SandboxBackend;
  rigId?: string | null;
  rigVersionId?: string | null;
  channelId?: string | null;
  firstPartyMcpPermissions?: Permission[] | null;
  firstPartyMcpTools?: FirstPartyMcpToolName[];
  instructions?: string | null;
  /**
   * The agent the chat is started with. It runs on the agent's current
   * revision (`agent_prompt_revision`); the agent must be one of this
   * workspace's that the creating person can see. `subjectId` names that
   * person when the creating subject is not one (an automation run is
   * created as its task; its owner's Only me agents count).
   */
  agent?: { id: string; subjectId?: string | null } | null;
  /**
   * The organization agent version the chat runs (`agent_version`), the
   * version whose Instructions are in its prompt, and what the create changed.
   * Absent for every other chat; a child chat inherits its parent's.
   */
  orgAgent?: {
    agentId: string;
    version: number;
    promptVersion: number | null;
    overrides: Record<string, { agent: unknown; chat: unknown }> | null;
  } | null;
  /**
   * No person will see or answer a question until the task ends. Recorded only
   * under the reserved metadata key, which a caller-supplied value never sets.
   */
  unattended?: boolean;
  /**
   * Changeable unattended setting (migration 1111), set only by first-party
   * creators such as the scheduler; omitted leaves it to the create option.
   */
  unattendedSetting?: SessionUnattendedSetting;
  /** Vault narrowing for this session (0739); omission is `{ mode: "all" }`. */
  vaultPolicy?: import("@opengeni/contracts").VaultPolicy | undefined;
  policyRole?: string | null;
  /** Agent-to-agent reach (migration 0427); omitted means the workspace default. */
  agentAccess?: SessionAgentAccess;
  /** Opaque end-user label; omitted or null means none. */
  scopeSubjectId?: SessionScopeSubjectId | null;
  /** Typed Memory selector (migration 0427); omitted means the workspace layer. */
  memoryScope?: SessionMemoryScope;
  parentSessionId?: string | null;
  /** Freezes a new root session's code_search decision; omitted uses the boot-installed policy. */
  codeSearchDeploymentPolicy?: CodeSearchDeploymentPolicy;
  /**
   * Frozen agent configuration (migration 0559). Omitted or null writes a
   * legacy session. When provided it also participates in keyed-create replay.
   */
  agentConfig?: ResolvedAgentConfig | null;
  createIdempotencyKey?: string | null;
  /** Exact explicit installed-Skill selection used for keyed-create replay. */
  selectedInstalledSkillIds?: string[];

  sandboxGroupId?: string | null;
  sandboxOs?: SandboxOs;
  /** "large": the session asked for the larger sandbox. Omitted or null: standard. */
  sandboxSize?: "standard" | "large" | null;
  /** Exact accepted generated-session compaction policy; internal lifecycle callers only. */
  frozenCodexCompactionMode?: Session["codexCompactionMode"];
  /** Exact accepted root-session depth policy; internal lifecycle callers only. */
  frozenNestedAgentDepthPolicy?: {
    effectiveMaxNestedAgentDepth: number;
    nestedAgentDepthPolicySource: NestedAgentDepthPolicySource;
  };
  mcpServers?: CreateSessionMcpServerInput[];
  personalConnectionDelegations?: McpPersonalConnectionDelegation[];
  mcpAccountBindings?: McpConnectionAccountBinding[] | null;
  /** The creating person's account intent, copied onto the first turn. */
  connectionAccountIntent?: ConnectionAccountIntent | null;
  initialPersonalResourceAttachmentIntent?: PersonalResourceAttachmentIntent | null;
  initialXaiProviderAccountAuthoritySnapshot?: XaiProviderAccountAuthoritySnapshotV1;
  initialClaudeProviderAccountAuthoritySnapshot?: ClaudeProviderAccountAuthoritySnapshotV1;
  maxNestedAgentDepthOverride?: number | null;
  allowNestedAgentDepthIncrease?: boolean;
  subjectId?: string | null;
  /**
   * An archived-session import: its `beforeCreateCommit` marks the session
   * imported, which has no accepted-authority source (0716), so the writer
   * copies no compatibility record for it.
   */
  archivedImport?: true;
  /**
   * `beforeCreateCommit` reauthorizes under the organization membership
   * lifecycle lock (external continuation authority). The create then takes
   * that lock before any workspace or session lock, whatever its visibility,
   * in the mode the callback uses: "exclusive" for a callback that takes it
   * exclusively, so it never upgrades a shared hold (two creates each holding
   * it shared and then waiting to upgrade would deadlock), or "shared" for a
   * callback that only reads under it in shared mode. Private and Site
   * creates without a callback hold it shared; others not at all.
   */
  organizationMembershipFence?: "shared" | "exclusive";
  /** Trusted, transaction-local linkage run after the exact session row and
   * MCP metadata exist but before either can commit. It must perform database
   * work only; throwing rolls the complete create/replay transaction back. */
  beforeCreateCommit?: (
    tx: Database,
    sessionId: string,
    context?: { created: boolean },
  ) => Promise<void>;
};
