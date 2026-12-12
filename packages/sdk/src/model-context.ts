export type ModelContextInstructionLayerId =
  | "operational_contract"
  | "persona_and_core"
  | "workspace_governance"
  | "session_instructions"
  | "workspace_memory"
  | "skill_catalog"
  | "codemode"
  | "code_search"
  | "git_bindings"
  | "builtin_skills"
  | "genesis_title"
  | "sdk_capability_instructions"
  | "sandbox_preamble"
  | "sandbox_filesystem"
  | "sent_system_instructions"
  | "identity"
  | "agent_instructions";

/** Sections of a modular operational contract, in composition order. */
export type AgentPromptModuleId =
  | "base_behavior"
  | "runtime_mechanics"
  | "renderer_markdown"
  | "sandbox"
  | "connected_machine"
  | "repositories"
  | "workspace_environment"
  | "rig"
  | "artifacts"
  | "media"
  | "goals"
  | "subagents"
  | "knowledge"
  | "skills"
  | "secrets"
  | "admin"
  | "attachments"
  | "unattended";

export type ModelContextInstructionModule = {
  id: AgentPromptModuleId;
  chars: number;
};

export type ModelContextInstructionLayer = {
  id: ModelContextInstructionLayerId;
  title: string;
  content: string;
  utf8Bytes: number;
  estimatedTokens: number;
  /** Present on the operational contract of sessions with an agent configuration. */
  modules?: ModelContextInstructionModule[] | undefined;
};

export type ModelContextToolVisibility = "eager" | "searchable";

export type ModelContextTool = {
  name: string;
  type: string;
  visibility: ModelContextToolVisibility;
  description?: string | undefined;
  namespace?: string | undefined;
  schema?: unknown | undefined;
  utf8Bytes: number;
  estimatedTokens: number;
};

export type ModelContextSkillKind = "preference_descriptor" | "runtime_skill" | "native_tool_skill";

export type ModelContextSkill = {
  kind: ModelContextSkillKind;
  name: string;
  description: string;
  source?: string | undefined;
  path?: string | undefined;
};

export type ModelContextTokenCounts = {
  instructions: number;
  tools: number;
  prefix: number;
};

export type ModelContextSnapshot = {
  providerRequest?:
    | {
        provider: string;
        body: string | null;
        unavailableReason?: string | undefined;
        parts: {
          key: string;
          estimatedTokens: number | null;
          utf8Bytes: number;
          itemEstimatedTokens?: (number | null)[] | undefined;
        }[];
      }
    | undefined;
  version: 1;
  capturedAt: string;
  source: "model_request";
  requestIndex: number;
  instructions: string;
  layers: ModelContextInstructionLayer[];
  tools: ModelContextTool[];
  skills: ModelContextSkill[];
  tokens: ModelContextTokenCounts;
};

export type SessionModelContextResponse = {
  sessionId: string;
  attemptId: string | null;
  turnId: string | null;
  snapshot: ModelContextSnapshot | null;
};

/** What a share of a chat's context is spent on. */
export type SessionContextPartId =
  | "instructions"
  | "tools"
  | "skills"
  | "conversation"
  | "tool_results"
  | "files"
  | "other";

export type SessionDetailsKnowledgeScope = "organization" | "workspace" | "personal";

/**
 * `GET /v1/workspaces/:workspaceId/sessions/:sessionId/details`: a cheap
 * summary of one chat for its Details panel, from stored data. A field the
 * server cannot know honestly is null.
 */
export type SessionDetailsResponse = {
  sessionId: string;
  /** Null until a model response of the chat reported its input tokens. */
  context: {
    /** Provider-reported input tokens of the latest model response, cached included. */
    usedTokens: number;
    windowTokens: number | null;
    compactAtTokens: number | null;
    /** Largest first, summing exactly to `usedTokens`; null when not broken down. */
    parts: { id: SessionContextPartId; tokens: number }[] | null;
    /** When the model call `parts` describes completed; null with `parts`. */
    capturedAt: string | null;
  } | null;
  /** The chat's connectors, and how many have an account the reader must sign in to again. */
  connections: { total: number; needsReconnect: number } | null;
  /** Instruction layers applied to the chat's latest model request. */
  instructions: { active: number } | null;
  /**
   * The Knowledge scopes the chat's agent can search; `active` is the number
   * of scopes, not of Knowledge entries.
   */
  knowledge: { active: number; scopes: SessionDetailsKnowledgeScope[] } | null;
};
