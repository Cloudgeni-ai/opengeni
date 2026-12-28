import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

export const AGENT_CAPABILITY_IDS = [
  "webSearch",
  "humanInput",
  "notifications",
  "skills",
  "goals",
  "subagents",
  "knowledge",
  "schedules",
  "artifacts",
  "browser",
  "secrets",
  "media",
  "workspaceFiles",
  "workspaceConnectors",
  "workspaceAdmin",
  "privacyFacts",
] as const;

export const AgentCapabilityId = /* @__PURE__ */ defineSchema(() => z.enum(AGENT_CAPABILITY_IDS));

export type AgentCapabilityId = z.infer<typeof AgentCapabilityId>;

/** Boolean capabilities: every capability except the three-state `skills`. */
export type AgentBooleanCapabilityId = Exclude<AgentCapabilityId, "skills">;

export const AGENT_BOOLEAN_CAPABILITY_IDS = AGENT_CAPABILITY_IDS.filter(
  (id): id is AgentBooleanCapabilityId => id !== "skills",
);

/** `read` reads installed Skills; `manage` also saves/installs/publishes/removes. */
export const AgentSkillsCapability = /* @__PURE__ */ defineSchema(() =>
  z.union([z.literal("read"), z.literal("manage"), z.literal(false)]),
);

export type AgentSkillsCapability = z.infer<typeof AgentSkillsCapability>;

export const AgentCapabilityStartingPoint = /* @__PURE__ */ defineSchema(() =>
  z.enum(["all", "none"]),
);

export type AgentCapabilityStartingPoint = z.infer<typeof AgentCapabilityStartingPoint>;

export const AgentCapabilityToggles = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      webSearch: primitives.optionalBoolean,
      humanInput: primitives.optionalBoolean,
      notifications: primitives.optionalBoolean,
      skills: AgentSkillsCapability.optional(),
      goals: primitives.optionalBoolean,
      subagents: primitives.optionalBoolean,
      knowledge: primitives.optionalBoolean,
      schedules: primitives.optionalBoolean,
      artifacts: primitives.optionalBoolean,
      browser: primitives.optionalBoolean,
      secrets: primitives.optionalBoolean,
      media: primitives.optionalBoolean,
      workspaceFiles: primitives.optionalBoolean,
      workspaceConnectors: primitives.optionalBoolean,
      workspaceAdmin: primitives.optionalBoolean,
      privacyFacts: primitives.optionalBoolean,
    })
    .strict(),
);

export type AgentCapabilityToggles = z.infer<typeof AgentCapabilityToggles>;

/**
 * `"all"`: everything this workspace offers (today's behavior). `"none"`: the
 * session's own tools plus essentials (human input and reading Skills). An
 * object starts from one of them and switches individual capabilities.
 */
export const AgentCapabilities = /* @__PURE__ */ defineSchema(() =>
  z.union([
    z.literal("all"),
    z.literal("none"),
    AgentCapabilityToggles.extend({ from: AgentCapabilityStartingPoint }).strict(),
  ]),
);

export type AgentCapabilities = z.infer<typeof AgentCapabilities>;

export const ResolvedAgentCapabilities = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      webSearch: primitives.boolean,
      humanInput: primitives.boolean,
      notifications: primitives.boolean,
      skills: AgentSkillsCapability,
      goals: primitives.boolean,
      subagents: primitives.boolean,
      knowledge: primitives.boolean,
      schedules: primitives.boolean,
      artifacts: primitives.boolean,
      browser: primitives.boolean,
      secrets: primitives.boolean,
      media: primitives.boolean,
      workspaceFiles: primitives.boolean,
      workspaceConnectors: primitives.boolean,
      workspaceAdmin: primitives.boolean,
      privacyFacts: primitives.boolean,
    })
    .strict(),
);

export type ResolvedAgentCapabilities = z.infer<typeof ResolvedAgentCapabilities>;

/**
 * The frozen per-session configuration (`sessions.agent_config`). `capabilities`
 * is the effective map; `unavailable` names capabilities the configuration
 * wanted on but this deployment does not offer (reported off, never widened
 * later without a new resolution).
 */
/**
 * Configurations frozen before a capability existed lack it; stored rows are
 * never rewritten. `secrets` reads as `from === "all"` (Q-17). `notifications`
 * was part of `humanInput` until it was split out, so it reads as the stored
 * `humanInput` and those sessions keep exactly the tools they had.
 * `privacyFacts` was always attached before it became a capability, so it
 * reads as on.
 */
export function withStoredLaterCapabilities(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const config = value as { from?: unknown; capabilities?: unknown };
  const capabilities = config.capabilities;
  if (capabilities === null || typeof capabilities !== "object" || Array.isArray(capabilities)) {
    return value;
  }
  const hasSecrets = Object.hasOwn(capabilities, "secrets");
  const hasNotifications = Object.hasOwn(capabilities, "notifications");
  const hasPrivacyFacts = Object.hasOwn(capabilities, "privacyFacts");
  if (hasSecrets && hasNotifications && hasPrivacyFacts) return value;
  return {
    ...config,
    capabilities: {
      ...capabilities,
      ...(hasSecrets ? {} : { secrets: config.from === "all" }),
      ...(hasNotifications
        ? {}
        : { notifications: (capabilities as { humanInput?: unknown }).humanInput === true }),
      ...(hasPrivacyFacts ? {} : { privacyFacts: true }),
    },
  };
}

const SKILLS_RANK: Record<string, number> = { false: 0, read: 1, manage: 2 };

function skillsRank(value: AgentSkillsCapability): number {
  return SKILLS_RANK[String(value)] ?? 0;
}

export function allAgentCapabilities(): ResolvedAgentCapabilities {
  return {
    webSearch: true,
    humanInput: true,
    notifications: true,
    skills: "manage",
    goals: true,
    subagents: true,
    knowledge: true,
    schedules: true,
    artifacts: true,
    browser: true,
    secrets: true,
    media: true,
    workspaceFiles: true,
    workspaceConnectors: true,
    workspaceAdmin: true,
    privacyFacts: true,
  };
}

/** `"none"`: the session's own tools plus the essentials. */
export function noneAgentCapabilities(): ResolvedAgentCapabilities {
  return {
    webSearch: false,
    humanInput: true,
    notifications: false,
    skills: "read",
    goals: false,
    subagents: false,
    knowledge: false,
    schedules: false,
    artifacts: false,
    browser: false,
    secrets: false,
    media: false,
    workspaceFiles: false,
    workspaceConnectors: false,
    workspaceAdmin: false,
    privacyFacts: false,
  };
}

/**
 * The starting point of a saved request: a workspace default or a schedule's
 * stored request. Saved requests keep the meaning they had before
 * `notifications` and `privacyFacts` existed: under "none", notifications came
 * with human input and privacy facts were always attached. A request sent with
 * a session create starts from `noneAgentCapabilities()`.
 */
export function savedRequestBaseCapabilities(
  from: AgentCapabilityStartingPoint,
): ResolvedAgentCapabilities {
  return from === "all"
    ? allAgentCapabilities()
    : { ...noneAgentCapabilities(), notifications: true, privacyFacts: true };
}

export function agentCapabilityEnabled(
  capabilities: ResolvedAgentCapabilities,
  id: AgentCapabilityId,
): boolean {
  return id === "skills" ? capabilities.skills !== false : capabilities[id] === true;
}

/** Clamp `value` to `ceiling` (children and agent callers never widen). */
export function intersectAgentCapabilities(
  value: ResolvedAgentCapabilities,
  ceiling: ResolvedAgentCapabilities,
): ResolvedAgentCapabilities {
  const next = { ...value };
  for (const id of AGENT_BOOLEAN_CAPABILITY_IDS) {
    next[id] = value[id] && ceiling[id];
  }
  next.skills =
    skillsRank(value.skills) <= skillsRank(ceiling.skills) ? value.skills : ceiling.skills;
  return next;
}

/** First capability `value` enables beyond `ceiling`, or null. */
export function agentCapabilityWidening(
  value: ResolvedAgentCapabilities,
  ceiling: ResolvedAgentCapabilities,
): AgentCapabilityId | null {
  for (const id of AGENT_CAPABILITY_IDS) {
    if (id === "skills") {
      if (skillsRank(value.skills) > skillsRank(ceiling.skills)) return id;
    } else if (value[id] && !ceiling[id]) {
      return id;
    }
  }
  return null;
}

export function normalizeCapabilities(capabilities: AgentCapabilities): {
  from: AgentCapabilityStartingPoint;
  toggles: AgentCapabilityToggles;
} {
  if (capabilities === "all" || capabilities === "none") return { from: capabilities, toggles: {} };
  const { from, ...toggles } = capabilities;
  return { from, toggles };
}

export function applyToggles(
  base: ResolvedAgentCapabilities,
  toggles: AgentCapabilityToggles,
): ResolvedAgentCapabilities {
  const next = { ...base };
  for (const id of AGENT_CAPABILITY_IDS) {
    const value = toggles[id];
    if (value === undefined) continue;
    if (id === "skills") next.skills = value as AgentSkillsCapability;
    else next[id] = value as boolean;
  }
  // Notifications were part of human input; switching human input off still
  // switches them off unless the toggles name them.
  if (toggles.humanInput === false && toggles.notifications === undefined) {
    next.notifications = false;
  }
  return next;
}
