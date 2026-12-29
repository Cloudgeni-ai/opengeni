import {
  AGENT_TASK_TOOL_NAMES,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  FIRST_PARTY_MCP_TOOL_NAMES,
  type FirstPartyMcpToolName as FirstPartyMcpToolNameType,
  type Session,
  agentConfigFirstPartyMcpTools,
  currentAgentLearningToolSelection,
  isUnselectableFirstPartyMcpTool,
  resolveWorkspaceAgentTasksEnabled,
  resolveWorkspaceSessionToolDefaults,
} from "@opengeni/contracts";
import { isRetiredNativeAtlassianTool } from "@opengeni/contracts/atlassian-native-retirement";
import type { Settings } from "../settings/schema";

export type FirstPartyMcpToolPolicy = {
  default: FirstPartyMcpToolNameType[];
  allowed: FirstPartyMcpToolNameType[];
};

export type FirstPartyMcpToolPolicySettings = Pick<
  Settings,
  | "defaultFirstPartyMcpTools"
  | "allowedFirstPartyMcpTools"
  | "artifactMaterializerDeployed"
  | "eventTriggersEnabled"
>;

const EDITABLE_ARTIFACT_EXPORT_TOOLS: readonly FirstPartyMcpToolNameType[] = [
  "editable_artifact_export",
  "editable_artifact_export_status",
];

/** Tools for event sources and events; they exist only where event triggers run. */
const EVENT_TRIGGER_TOOLS: readonly FirstPartyMcpToolNameType[] = [
  "event_sources_list",
  "events_get",
  "event_sources_create_webhook",
  "event_sources_update",
  "event_sources_delete",
];

/**
 * First-party tools whose backing workload this deployment does not run. They
 * are absent from the ceiling (never offered) and an explicit request for one
 * is dropped rather than rejected: it is a deployment fact, not a caller error.
 */
export function deploymentUnavailableFirstPartyMcpTools(
  settings: Pick<Settings, "artifactMaterializerDeployed" | "eventTriggersEnabled">,
): ReadonlySet<FirstPartyMcpToolNameType> {
  return new Set([
    ...(settings.artifactMaterializerDeployed ? [] : EDITABLE_ARTIFACT_EXPORT_TOOLS),
    ...(settings.eventTriggersEnabled ? [] : EVENT_TRIGGER_TOOLS),
  ]);
}

/** Resolve the deployment's session-tool defaults and hard execution ceiling. */
export function resolveFirstPartyMcpToolPolicy(
  settings: FirstPartyMcpToolPolicySettings,
): FirstPartyMcpToolPolicy {
  const unavailable = deploymentUnavailableFirstPartyMcpTools(settings);
  const allowed = currentAgentLearningToolSelection(
    settings.allowedFirstPartyMcpTools ?? [...FIRST_PARTY_MCP_TOOL_NAMES],
  ).filter((tool) => !isRetiredNativeAtlassianTool(tool) && !unavailable.has(tool));
  const allowedSet = new Set(allowed);
  const defaults = currentAgentLearningToolSelection(
    settings.defaultFirstPartyMcpTools ?? [...DEFAULT_FIRST_PARTY_MCP_TOOLS],
  );
  return {
    default: defaults.filter((tool) => allowedSet.has(tool)),
    allowed: [...allowed],
  };
}

/**
 * The deployment's tool policy as a client may select from it: without the
 * tools only a ready-made agent's setup chat lists, which no selection holds.
 */
export function selectableFirstPartyMcpToolPolicy(
  settings: FirstPartyMcpToolPolicySettings,
): FirstPartyMcpToolPolicy {
  const policy = resolveFirstPartyMcpToolPolicy(settings);
  return {
    default: policy.default.filter((tool) => !isUnselectableFirstPartyMcpTool(tool)),
    allowed: policy.allowed.filter((tool) => !isUnselectableFirstPartyMcpTool(tool)),
  };
}

/**
 * Apply the deployment ceiling to an existing durable session selection. A
 * setup chat's own tools are never selected: that chat lists them itself.
 */
export function allowedFirstPartyMcpToolsForSession(
  settings: FirstPartyMcpToolPolicySettings,
  selected: readonly FirstPartyMcpToolNameType[] | null | undefined,
): FirstPartyMcpToolNameType[] {
  const policy = resolveFirstPartyMcpToolPolicy(settings);
  const allowed = new Set(policy.allowed);
  const tools = new Set(currentAgentLearningToolSelection(selected ?? policy.default));
  // Existing sessions with pause authority also receive its resume counterpart.
  if (tools.has("goal_pause")) tools.add("goal_resume");
  return [...tools].filter((tool) => allowed.has(tool) && !isUnselectableFirstPartyMcpTool(tool));
}

/**
 * The built-in tools a chat gets from the workspace's saved defaults, or the
 * deployment's without any. Old names in a saved list become today's before
 * the ceiling applies, exactly as when a turn reads that list.
 */
export function defaultFirstPartyMcpToolsForSession(
  settings: FirstPartyMcpToolPolicySettings,
  workspaceDefaults: readonly FirstPartyMcpToolNameType[] | null | undefined,
): FirstPartyMcpToolNameType[] {
  return workspaceDefaults
    ? allowedFirstPartyMcpToolsForSession(settings, workspaceDefaults)
    : resolveFirstPartyMcpToolPolicy(settings).default;
}

/** Resolve durable selection intent before freezing a new attempt's catalog. */
export function resolveSessionFirstPartyMcpTools(
  settings: FirstPartyMcpToolPolicySettings,
  session: Pick<Session, "firstPartyMcpTools" | "toolPolicy"> & Partial<Pick<Session, "agent">>,
  workspaceSettings: unknown,
): FirstPartyMcpToolNameType[] {
  let selected: readonly FirstPartyMcpToolNameType[] | null | undefined =
    session.firstPartyMcpTools;
  if (session.toolPolicy.firstPartyMode === "workspace_default") {
    // Follow today's defaults, plus any tools the creator guaranteed on top.
    const defaults = resolveWorkspaceSessionToolDefaults(workspaceSettings)?.firstPartyMcpTools;
    const additions = session.toolPolicy.firstPartyAdditions ?? [];
    selected = additions.length
      ? [
          ...new Set([
            ...(defaults ?? resolveFirstPartyMcpToolPolicy(settings).default),
            ...additions,
          ]),
        ]
      : defaults;
  }
  const allowed = allowedFirstPartyMcpToolsForSession(settings, selected);
  return session.agent ? agentConfigFirstPartyMcpTools(session.agent, allowed) : allowed;
}

/**
 * The tools a chat has, with those of tasks where its workspace turned them on for its
 * top-level chat and it has goals: a chat that owns a task is kept going on it like one.
 * No selection holds them, so nothing changes while tasks are off.
 */
export function withAgentTaskTools(
  settings: FirstPartyMcpToolPolicySettings,
  tools: readonly FirstPartyMcpToolNameType[],
  workspaceSettings: unknown,
  rootSessionId: string,
): FirstPartyMcpToolNameType[] {
  const on = resolveWorkspaceAgentTasksEnabled(workspaceSettings, rootSessionId);
  if (!tools.includes("goal_set") || !on) return [...tools];
  const { allowed } = resolveFirstPartyMcpToolPolicy(settings);
  return [...tools, ...AGENT_TASK_TOOL_NAMES.filter((tool) => allowed.includes(tool))];
}
