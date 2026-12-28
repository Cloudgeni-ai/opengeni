/**
 * Agent configuration: one `agent` object that describes what an Opengeni
 * agent is (identity), how it answers (renderer, instructions alias) and what
 * it can do (capabilities). Capabilities are product words; this folder owns
 * the single registry that maps every first-party tool to exactly one of them
 * (`tool-capabilities.ts`) and the pure resolution shared by every session
 * creator (API, MCP child, Slack, scheduled tasks, automations) and the
 * mid-session update.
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
 * These modules must not import runtime values from `../index` (the index
 * re-exports them); only types cross that edge.
 */

import type { FirstPartyMcpToolName } from "../tools/first-party-tools";
import {
  AGENT_CAPABILITY_IDS,
  type AgentCapabilityId,
  type AgentCapabilityStartingPoint,
  type AgentCapabilityToggles,
  type ResolvedAgentCapabilities,
  agentCapabilityEnabled,
  agentCapabilityWidening,
  allAgentCapabilities,
  applyToggles,
  intersectAgentCapabilities,
  noneAgentCapabilities,
  normalizeCapabilities,
  savedRequestBaseCapabilities,
} from "./capabilities";
import {
  AgentConfigError,
  type AgentConfigRequest,
  type AgentRenderer,
  type ResolvedAgentConfig,
  type ResolvedAgentConfigSource,
  type WorkspaceAgentDefaults,
} from "./config";
import { firstPartyMcpToolsForCapability } from "./tool-capabilities";

/** Hard limits: capabilities this deployment does not offer, with a reason. */
export type AgentConfigDeploymentLimits = {
  unavailable: Partial<Record<AgentCapabilityId, string>>;
};

export type AgentConfigCreator =
  | "api"
  | "slack"
  | "scheduled"
  | "automation"
  | "site_auth_maintenance";

/** What the workspace offers when a configuration is being created. */
export type AgentConfigWorkspaceContext = {
  /** Explicit `settings.sessionAgentDefaults`, honored only with admission enabled. */
  defaults: WorkspaceAgentDefaults | null;
  /** Legacy `settings.agentHumanInputEnabled`; false maps to `humanInput: false`. */
  humanInputEnabled: boolean;
};

export type AgentConfigParent =
  | { kind: "configured"; config: ResolvedAgentConfig }
  /** A null-config parent: its current effective capabilities are the ceiling. */
  | { kind: "legacy"; ceiling: ResolvedAgentCapabilities };

export type ResolveAgentConfigInput = {
  creator: AgentConfigCreator;
  /** The request `agent` object; undefined when omitted. */
  request?: AgentConfigRequest | undefined;
  /** The legacy session `instructions` field (alias target). */
  instructions?: string | undefined;
  workspace: AgentConfigWorkspaceContext;
  deployment: AgentConfigDeploymentLimits;
  /** Undefined for a top-level session. */
  parent?: AgentConfigParent | undefined;
  /** Whether the new session carries a goal. */
  goal: boolean;
};

export type ResolveAgentConfigResult = {
  config: ResolvedAgentConfig | null;
  /** The effective session instructions after the alias rule. */
  instructions: string | undefined;
};

function defaultRenderer(creator: AgentConfigCreator): AgentRenderer {
  return creator === "slack" ? "markdown" : "opengeni";
}

function agentConfigFromCapabilities(input: {
  from: AgentCapabilityStartingPoint;
  wanted: ResolvedAgentCapabilities;
  explicitOn: ReadonlySet<AgentCapabilityId>;
  deployment: AgentConfigDeploymentLimits;
  identity: string | null;
  renderer: AgentRenderer;
  source: ResolvedAgentConfigSource;
  titleInstructions?: string | null | undefined;
  inheritedUnavailable?: readonly AgentCapabilityId[] | undefined;
  inheritedUnavailableReasons?: Partial<Record<AgentCapabilityId, string>> | undefined;
}): ResolvedAgentConfig {
  const capabilities = { ...input.wanted };
  const unavailable = new Set<AgentCapabilityId>(input.inheritedUnavailable ?? []);
  const unavailableReasons: Partial<Record<AgentCapabilityId, string>> = {};
  for (const id of AGENT_CAPABILITY_IDS) {
    const reason = input.deployment.unavailable[id];
    if (reason === undefined || !agentCapabilityEnabled(capabilities, id)) continue;
    if (input.explicitOn.has(id)) {
      throw new AgentConfigError(
        "agent_capability_unavailable",
        `agent capability ${id} is not available on this deployment: ${reason}`,
        id,
      );
    }
    unavailable.add(id);
    if (id === "skills") capabilities.skills = false;
    else capabilities[id] = false;
  }
  for (const id of unavailable) {
    unavailableReasons[id] =
      input.deployment.unavailable[id] ??
      input.inheritedUnavailableReasons?.[id] ??
      "not available in the inherited configuration";
    if (id === "skills") capabilities.skills = false;
    else capabilities[id] = false;
  }
  return {
    version: 1,
    from: input.from,
    capabilities,
    unavailable: AGENT_CAPABILITY_IDS.filter((id) => unavailable.has(id)),
    ...(unavailable.size > 0 ? { unavailableReasons } : {}),
    identity: input.identity,
    renderer: input.renderer,
    source: input.source,
    ...(input.titleInstructions ? { titleInstructions: input.titleInstructions } : {}),
  };
}

function explicitOnToggles(toggles: AgentCapabilityToggles): Set<AgentCapabilityId> {
  const on = new Set<AgentCapabilityId>();
  for (const id of AGENT_CAPABILITY_IDS) {
    const value = toggles[id];
    if (value !== undefined && value !== false) on.add(id);
  }
  return on;
}

function resolveInstructionsAlias(
  request: AgentConfigRequest | undefined,
  instructions: string | undefined,
): string | undefined {
  const aliased = request?.instructions;
  if (
    aliased !== undefined &&
    instructions !== undefined &&
    aliased.trim() !== instructions.trim()
  ) {
    throw new AgentConfigError(
      "agent_config_conflict",
      "agent.instructions and instructions are both set and differ; send only one",
    );
  }
  return instructions ?? aliased;
}

/**
 * Resolve the frozen agent configuration for a new session.
 *
 * Order: deployment limits, then the workspace default, then the request, then
 * the parent (children only narrow). An omitted `agent` on a top-level
 * session resolves the workspace default, else `{ capabilities: "all" }`.
 * Returns `config: null` (exact legacy) only under a legacy parent, which
 * keeps its tree legacy, and for site-auth maintenance sessions.
 */
export function resolveAgentConfig(input: ResolveAgentConfigInput): ResolveAgentConfigResult {
  const { request } = input;
  const instructions = resolveInstructionsAlias(request, input.instructions);
  const requestConfigFields =
    request !== undefined &&
    (request.capabilities !== undefined ||
      request.identity !== undefined ||
      request.renderer !== undefined ||
      request.instructions !== undefined ||
      request.titleInstructions !== undefined);

  const parent = input.parent;
  const workspaceDefaults = withoutRetiredWorkspaceIdentity(input.workspace.defaults);

  // --- Omitted agent ---------------------------------------------------------
  if (!requestConfigFields) {
    if (parent?.kind === "configured") {
      return {
        config: withGoalImplication(
          { ...parent.config, source: "inherited" },
          input.goal,
          false,
          parent.config.capabilities,
        ),
        instructions,
      };
    }
    if (parent?.kind === "legacy") return { config: null, instructions };
    if (input.creator === "site_auth_maintenance") return { config: null, instructions };
    if (workspaceDefaults) {
      const config = resolveTopLevel(input, workspaceDefaults, "workspace_default");
      return { config, instructions };
    }
    const config = resolveTopLevel(input, { capabilities: "all" }, "deployment_default");
    return { config, instructions };
  }

  // --- Explicit agent ---------------------------------------------------------
  if (!parent) {
    const merged: WorkspaceAgentDefaults = {
      capabilities: request.capabilities ?? workspaceDefaults?.capabilities ?? "all",
      ...(request.identity !== undefined ? { identity: request.identity } : {}),
      ...((request.renderer ?? workspaceDefaults?.renderer)
        ? { renderer: request.renderer ?? workspaceDefaults?.renderer }
        : {}),
      ...(request.titleInstructions ? { titleInstructions: request.titleInstructions } : {}),
    };
    return {
      config: resolveTopLevel(input, merged, "request", request.capabilities === undefined),
      instructions,
    };
  }

  const ceiling = parent.kind === "configured" ? parent.config.capabilities : parent.ceiling;
  const parentConfig = parent.kind === "configured" ? parent.config : null;
  const requested = request.capabilities
    ? normalizeCapabilities(request.capabilities)
    : { from: (parentConfig?.from ?? "all") as AgentCapabilityStartingPoint, toggles: {} };
  // `"all"` for a child means the parent's set; `"none"` means the essentials
  // the parent also has. Only explicit toggles can widen, and that is refused.
  const base =
    requested.from === "all"
      ? { ...ceiling }
      : intersectAgentCapabilities(noneAgentCapabilities(), ceiling);
  const wanted = applyToggles(base, requested.toggles);
  const widened = agentCapabilityWidening(wanted, ceiling);
  if (widened) {
    throw new AgentConfigError(
      "agent_config_widening",
      `a child session may only narrow its parent's agent capabilities: ${widened}`,
      widened,
    );
  }
  const config = agentConfigFromCapabilities({
    from: requested.from,
    wanted,
    explicitOn: explicitOnToggles(requested.toggles),
    deployment: input.deployment,
    identity: request.identity !== undefined ? request.identity : (parentConfig?.identity ?? null),
    renderer: request.renderer ?? parentConfig?.renderer ?? defaultRenderer(input.creator),
    source: "request",
    titleInstructions:
      request.titleInstructions !== undefined
        ? request.titleInstructions
        : parentConfig?.titleInstructions,
    inheritedUnavailable: parentConfig?.unavailable,
    inheritedUnavailableReasons: parentConfig?.unavailableReasons,
  });
  return {
    config: withGoalImplication(config, input.goal, requested.toggles.goals === false, ceiling),
    instructions,
  };
}

/**
 * The workspace default identity is retired: a stored value is ignored, so a
 * new chat gets Opengeni's own identity unless its request names one. Workspace
 * instructions carry standing guidance instead.
 */
function withoutRetiredWorkspaceIdentity(
  defaults: WorkspaceAgentDefaults | null,
): WorkspaceAgentDefaults | null {
  if (!defaults) return null;
  const { identity: _retired, ...rest } = defaults;
  return rest;
}

function resolveTopLevel(
  input: ResolveAgentConfigInput,
  source: WorkspaceAgentDefaults & { titleInstructions?: string | null | undefined },
  sourceKind: ResolvedAgentConfigSource,
  capabilitiesFromWorkspace = false,
): ResolvedAgentConfig {
  const { from, toggles } = normalizeCapabilities(source.capabilities ?? "all");
  const saved =
    sourceKind === "workspace_default" ||
    capabilitiesFromWorkspace ||
    input.creator === "scheduled";
  const base = saved
    ? savedRequestBaseCapabilities(from)
    : from === "all"
      ? allAgentCapabilities()
      : noneAgentCapabilities();
  // "Everything this workspace offers": a workspace that turned structured
  // human input off keeps it off unless a toggle explicitly asks for it.
  if (!input.workspace.humanInputEnabled) {
    base.humanInput = false;
    base.notifications = false;
  }
  const wanted = applyToggles(base, toggles);
  // Turning human input back on in a workspace that switched it off brings its
  // notifications with it, as before they were split out (a saved "none"
  // request starts with notifications on, so it gets them back too).
  if (
    (from === "all" || saved) &&
    toggles.humanInput === true &&
    toggles.notifications === undefined
  ) {
    wanted.notifications = true;
  }
  const explicitGoalsOff = !capabilitiesFromWorkspace && toggles.goals === false;
  const config = agentConfigFromCapabilities({
    from,
    wanted,
    // A workspace default never fails a create: unavailable capabilities it
    // names are reported off instead. Only the request's own toggles are strict.
    explicitOn:
      sourceKind === "request" && !capabilitiesFromWorkspace
        ? explicitOnToggles(toggles)
        : new Set(),
    deployment: input.deployment,
    identity: source.identity ?? null,
    renderer: source.renderer ?? defaultRenderer(input.creator),
    source: sourceKind,
    titleInstructions: source.titleInstructions,
  });
  return withGoalImplication(config, input.goal, explicitGoalsOff, allAgentCapabilities());
}

/** Setting a goal implies `goals`; an explicit `goals: false` with a goal is a conflict. */
function withGoalImplication(
  config: ResolvedAgentConfig,
  goal: boolean,
  explicitGoalsOff: boolean,
  ceiling: ResolvedAgentCapabilities,
): ResolvedAgentConfig {
  if (!goal || config.capabilities.goals) return config;
  if (explicitGoalsOff) {
    throw new AgentConfigError(
      "agent_config_conflict",
      "a session with a goal needs the goals capability; remove goals: false or the goal",
      "goals",
    );
  }
  if (config.unavailable.includes("goals")) return config;
  if (!ceiling.goals) {
    throw new AgentConfigError(
      "agent_config_widening",
      "a child session with a goal needs the goals capability its parent does not have",
      "goals",
    );
  }
  return { ...config, capabilities: { ...config.capabilities, goals: true } };
}

/**
 * Resolve a mid-session update. Omitted fields keep the current values; a
 * legacy (null) session converts from `legacyCeiling` (its current effective
 * state). Agent callers may only narrow.
 */
export function resolveAgentConfigUpdate(input: {
  current: ResolvedAgentConfig | null;
  legacyCeiling: ResolvedAgentCapabilities;
  request: AgentConfigRequest;
  deployment: AgentConfigDeploymentLimits;
  onlyNarrow: boolean;
  /** A parent's configuration or legacy ceiling; children never widen past it. */
  parentCeiling?: ResolvedAgentCapabilities | undefined;
  goal: boolean;
}): ResolvedAgentConfig {
  const current: ResolvedAgentConfig = input.current ?? {
    version: 1,
    from: "all",
    capabilities: { ...input.legacyCeiling },
    unavailable: [],
    identity: null,
    renderer: "opengeni",
    source: "legacy_conversion",
  };
  let wanted = { ...current.capabilities };
  let from = current.from;
  let explicitOn = new Set<AgentCapabilityId>();
  let explicitGoalsOff = false;
  if (input.request.capabilities !== undefined) {
    const normalized = normalizeCapabilities(input.request.capabilities);
    from = normalized.from;
    const base = normalized.from === "all" ? allAgentCapabilities() : noneAgentCapabilities();
    wanted = applyToggles(base, normalized.toggles);
    explicitOn = explicitOnToggles(normalized.toggles);
    explicitGoalsOff = normalized.toggles.goals === false;
    // Starting points are clamped silently to what this session may hold;
    // explicit toggles beyond it are refused below.
    const implicitCeiling = input.onlyNarrow ? current.capabilities : input.parentCeiling;
    if (implicitCeiling) {
      const clamped = intersectAgentCapabilities(wanted, implicitCeiling);
      for (const id of AGENT_CAPABILITY_IDS) {
        if (!explicitOn.has(id)) {
          if (id === "skills") wanted.skills = clamped.skills;
          else wanted[id] = clamped[id];
        }
      }
    }
  }
  for (const [ceiling, who] of [
    [input.onlyNarrow ? current.capabilities : undefined, "an agent may only narrow its session"],
    [input.parentCeiling, "a child session may only narrow its parent's agent capabilities"],
  ] as const) {
    if (!ceiling) continue;
    const widened = agentCapabilityWidening(wanted, ceiling);
    if (widened) {
      throw new AgentConfigError("agent_config_widening", `${who}: ${widened}`, widened);
    }
  }
  const config = agentConfigFromCapabilities({
    from,
    wanted,
    explicitOn,
    deployment: input.deployment,
    identity: input.request.identity !== undefined ? input.request.identity : current.identity,
    renderer: input.request.renderer ?? current.renderer,
    source: input.current ? "request" : "legacy_conversion",
    titleInstructions:
      input.request.titleInstructions !== undefined
        ? input.request.titleInstructions
        : current.titleInstructions,
    // Capabilities a human re-enables are re-checked against the deployment.
    inheritedUnavailable: current.unavailable.filter(
      (id) => input.deployment.unavailable[id] !== undefined,
    ),
    inheritedUnavailableReasons: current.unavailableReasons,
  });
  return withGoalImplication(
    config,
    input.goal,
    explicitGoalsOff,
    input.parentCeiling ?? (input.onlyNarrow ? current.capabilities : allAgentCapabilities()),
  );
}

// ---------------------------------------------------------------------------
// Write-through to the legacy session columns
// ---------------------------------------------------------------------------

/** A capability is filtered out of legacy columns only when the config turns it off itself. */
export function capabilityFilteredOut(config: ResolvedAgentConfig, id: AgentCapabilityId): boolean {
  return !agentCapabilityEnabled(config.capabilities, id) && !config.unavailable.includes(id);
}

/**
 * Deployment limits derivable from the deployment's first-party ceiling: a
 * capability whose every first-party tool is outside the allowlist is not
 * offered. Callers add feature flags (for example hosted web search).
 */
export function agentConfigDeploymentLimitsFromAllowlist(
  allowed: readonly FirstPartyMcpToolName[],
  extra: Partial<Record<AgentCapabilityId, string>> = {},
): AgentConfigDeploymentLimits {
  const allowedSet = new Set(allowed);
  const unavailable: Partial<Record<AgentCapabilityId, string>> = {};
  for (const id of AGENT_CAPABILITY_IDS) {
    const tools = firstPartyMcpToolsForCapability(id);
    if (tools.length > 0 && !tools.some((tool) => allowedSet.has(tool))) {
      unavailable[id] = `its tools are not allowed on this server: ${tools.join(", ")}`;
    }
  }
  return { unavailable: { ...unavailable, ...extra } };
}
