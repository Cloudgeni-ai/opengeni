import type { FeatureUnavailableReason } from "./organization-policies";
import type { RepositoryResourceRef } from "./resources";
import type { SessionSkillInput } from "./skills";

/** Agent capability ids (see `@opengeni/contracts` agent-config). */
export type AgentCapabilityId =
  | "webSearch"
  | "humanInput"
  | "notifications"
  | "skills"
  | "goals"
  | "subagents"
  | "knowledge"
  | "schedules"
  | "artifacts"
  | "browser"
  | "secrets"
  | "media"
  | "workspaceFiles"
  | "workspaceConnectors"
  | "workspaceAdmin"
  | "privacyFacts";

/** `read` reads installed Skills; `manage` also changes them. */
export type AgentSkillsCapability = "read" | "manage" | false;

export type AgentCapabilityToggles = {
  webSearch?: boolean | undefined;
  humanInput?: boolean | undefined;
  notifications?: boolean | undefined;
  skills?: AgentSkillsCapability | undefined;
  goals?: boolean | undefined;
  subagents?: boolean | undefined;
  knowledge?: boolean | undefined;
  schedules?: boolean | undefined;
  artifacts?: boolean | undefined;
  browser?: boolean | undefined;
  secrets?: boolean | undefined;
  media?: boolean | undefined;
  workspaceFiles?: boolean | undefined;
  workspaceConnectors?: boolean | undefined;
  workspaceAdmin?: boolean | undefined;
  privacyFacts?: boolean | undefined;
};

/**
 * `"all"`: everything this workspace offers (today's behavior). `"none"`: the
 * session's own tools plus essentials. An object starts from one and toggles.
 */
export type AgentCapabilities =
  | "all"
  | "none"
  | ({ from: "all" | "none" } & AgentCapabilityToggles);

export type AgentRenderer = "opengeni" | "markdown";

/** An organization agent's key, or its id (a UUID). */
export type OrgAgentRef = string;

/** `agent: { ref, ... }` on session create: an organization agent plus this chat's changes. */
export type OrgAgentSessionRequest = import("@opengeni/contracts").OrgAgentSessionRequestInput;

export type OrgAgentOverridesMode = "allow" | "reject";

/** The organization agent a chat runs (`Session.orgAgent`). */
export type SessionOrgAgent = import("@opengeni/contracts").SessionOrgAgent;

export type AgentConfigRequest = {
  capabilities?: AgentCapabilities | undefined;
  /** Replaces only Opengeni's identity lines (max 8,000 chars); null = default identity. */
  identity?: string | null | undefined;
  /** Alias of the session `instructions` field. */
  instructions?: string | undefined;
  renderer?: AgentRenderer | undefined;
  /**
   * How automatic chat titles are written, added after the title request's
   * fixed rules (max 8,000 chars), for example "If the messages have no clear
   * language, write the title in Norwegian bokmål."; null clears it.
   */
  titleInstructions?: string | null | undefined;
  /** Vaults this session may use (input only); intersected with the parent's policy. */
  vaultPolicy?: VaultPolicy | undefined;
};

/** Which vaults a session or schedule may use (see `@opengeni/contracts` VaultPolicy). */
export type VaultPolicy = { mode: "all" } | { mode: "selected"; vaultIds: string[] };

export type WorkspaceAgentDefaults = {
  capabilities?: AgentCapabilities | undefined;
  /**
   * @deprecated Accepted but ignored: new chats no longer take a workspace
   * agent identity. Put standing guidance in workspace instructions, and give a
   * distinct agent its own identity through Agents or the per-chat
   * `agent.identity`.
   */
  identity?: string | null | undefined;
  renderer?: AgentRenderer | undefined;
};

export type ResolvedAgentCapabilities = {
  webSearch: boolean;
  humanInput: boolean;
  notifications: boolean;
  skills: AgentSkillsCapability;
  goals: boolean;
  subagents: boolean;
  knowledge: boolean;
  schedules: boolean;
  artifacts: boolean;
  browser: boolean;
  secrets: boolean;
  media: boolean;
  workspaceFiles: boolean;
  workspaceConnectors: boolean;
  workspaceAdmin: boolean;
  privacyFacts: boolean;
};

export type ResolvedAgentConfig = {
  version: 1;
  from: "all" | "none";
  capabilities: ResolvedAgentCapabilities;
  /** Capabilities wanted on but not offered by this deployment. */
  unavailable: AgentCapabilityId[];
  /** Why each unavailable capability is off; present whenever `unavailable` is non-empty. */
  unavailableReasons?: Partial<Record<AgentCapabilityId, string>> | undefined;
  identity: string | null;
  renderer: AgentRenderer;
  source:
    | "request"
    | "workspace_default"
    | "deployment_default"
    | "inherited"
    | "legacy_conversion";
  /** The host's title instructions; absent when none are set. */
  titleInstructions?: string | undefined;
};

export type AgentEffectiveTools = {
  capabilities: ResolvedAgentCapabilities;
  unavailable: AgentCapabilityId[];
  /** False until exact runtime media adapters (including credential identity) are resolved. */
  mediaToolsKnown?: boolean | undefined;
  tools: Array<{
    name: string;
    capability: AgentCapabilityId | "runtime" | "sandbox" | "product";
    source: "first_party" | "runtime" | "hosted" | "sandbox" | "mcp";
    visibility?: "upfront" | "search" | undefined;
  }>;
  mcpServers: Array<{
    id: string;
    capability: AgentCapabilityId | "runtime" | "product";
    toolsKnown: boolean;
  }>;
};

/**
 * `PUT .../sessions/:id/skills`. Replaces every Skill the session carries
 * itself; an empty list removes them all.
 */
export type UpdateSessionSkillsRequest = {
  skills: SessionSkillInput[];
  /** The session's current `toolPolicyVersion` (shared CAS). */
  expectedVersion: number;
};

/**
 * `POST .../sessions/:id/resources/remove`. Removes attached repositories from
 * the session and its child sessions. Access ends on the next Git or GitHub
 * call; the next turn removes the repository folders. Repositories that are
 * not attached are ignored.
 */
export type RemoveSessionResourcesRequest = {
  resources: Array<{ kind: "repository"; uri: string }>;
};

/** One repository removed from a session (`Session.removedRepositories`). */
export type SessionRemovedRepository = {
  id: string;
  resource: RepositoryResourceRef;
  removedAt: string;
  /** True until the next turn has removed the folder from the sandbox. */
  sandboxCleanupPending: boolean;
};

/** `PUT .../sessions/:id/agent`. Omitted agent fields keep their current values. */
export type UpdateSessionAgentRequest = {
  agent: AgentConfigRequest;
  /** The session's current `toolPolicyVersion` (shared CAS). */
  expectedVersion: number;
};

export type ClientAgentConfig = {
  /** @deprecated Agent configuration is always on; current servers always report `true`. */
  enabled: boolean;
  /** @deprecated Omitted `agent` always resolves `{ capabilities: "all" }`; always `true`. */
  defaultForNewSessions: boolean;
  capabilities: Array<{
    id: AgentCapabilityId;
    available: boolean;
    reason?: string | undefined;
    /** `region_restricted` when EU-only inference switched it off ("Not supported in EU"). */
    code?: FeatureUnavailableReason | undefined;
  }>;
};

/** `error.details.code` of a 422 agent-configuration failure. */
export type AgentConfigErrorCode =
  | "agent_capability_unavailable"
  | "agent_config_conflict"
  | "agent_config_widening"
  /** Returned only by older servers that predate always-on agent configuration. */
  | "agent_config_not_enabled";
