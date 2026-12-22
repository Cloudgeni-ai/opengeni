/**
 * Agent configuration: one `agent` object that describes what an Opengeni
 * agent is (identity), how it answers (renderer, instructions alias) and what
 * it can do (capabilities). Capabilities are product words; this module owns
 * the single registry that maps every first-party tool to exactly one of them
 * and the pure resolution shared by every session creator (API, MCP child,
 * Slack, scheduled tasks, automations) and the mid-session update.
 *
 * Invariants:
 * - `"all"` reproduces the creator's legacy tool values exactly: capability
 *   filtering only removes tools of capabilities that are OFF, and every
 *   capability is ON under `"all"` (deployment-disabled capabilities are
 *   reported but never rewrite the stored selection; the runtime enforces them).
 * - A session with no configuration (`null`) keeps byte-identical legacy
 *   behavior; nothing here runs for it.
 * - Children and agent callers may only narrow.
 *
 * This module must not import runtime values from `./index` (the index
 * re-exports it); only types cross that edge.
 */

export {
  AGENT_CAPABILITY_IDS,
  AgentCapabilityId,
  type AgentBooleanCapabilityId,
  AGENT_BOOLEAN_CAPABILITY_IDS,
  AgentSkillsCapability,
  AgentCapabilityStartingPoint,
  AgentCapabilityToggles,
  AgentCapabilities,
  ResolvedAgentCapabilities,
  allAgentCapabilities,
  noneAgentCapabilities,
  savedRequestBaseCapabilities,
  agentCapabilityEnabled,
  intersectAgentCapabilities,
  agentCapabilityWidening,
} from "./agent-config/capabilities";
export * from "./agent-config/capability-descriptions";
export * from "./agent-config/config";
export * from "./agent-config/effective-tools";
export {
  type AgentConfigDeploymentLimits,
  type AgentConfigCreator,
  type AgentConfigWorkspaceContext,
  type AgentConfigParent,
  type ResolveAgentConfigInput,
  type ResolveAgentConfigResult,
  resolveAgentConfig,
  resolveAgentConfigUpdate,
  agentConfigDeploymentLimitsFromAllowlist,
} from "./agent-config/resolution";
export * from "./agent-config/tool-capabilities";
