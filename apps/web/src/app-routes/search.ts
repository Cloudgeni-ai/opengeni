import {
  type CapabilitiesSection,
  type ReadyMadeKind,
  capabilitiesSectionFromSearch,
  readyMadeKindFromSearch,
} from "@/components/capabilities/capabilities-section";
import { type AutomationReturnSearch, automationPageReturn } from "@/lib/automation-return";
import { COMMON_AGENT_TRIGGER_KEYS, type CommonAgentTrigger } from "@opengeni/contracts";
import { type ReturnToSearch, parseReturnTo } from "@opengeni/react/app/lib/return-to";

/** `?section=` names a Capabilities tab; `?kind=` narrows Ready-made. */
export function capabilitiesSearch(search: Record<string, unknown>): ReturnToSearch & {
  section?: CapabilitiesSection;
  kind?: ReadyMadeKind;
} {
  const section = capabilitiesSectionFromSearch(search.section);
  const kind = section === "ready-made" ? readyMadeKindFromSearch(search.kind) : undefined;
  return { ...(section ? { section } : {}), ...(kind ? { kind } : {}), ...parseReturnTo(search) };
}

const AUTOMATIONS_SEARCH_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

type AutomationsSearch = ReturnToSearch & {
  sourceSessionId?: string;
  taskId?: string;
  targetSessionId?: string;
};

export function automationsSearch(search: Record<string, unknown>): AutomationsSearch {
  return {
    ...parseReturnTo(search),
    ...(typeof search.sourceSessionId === "string" &&
    AUTOMATIONS_SEARCH_UUID.test(search.sourceSessionId)
      ? { sourceSessionId: search.sourceSessionId }
      : {}),
    ...(typeof search.targetSessionId === "string" &&
    AUTOMATIONS_SEARCH_UUID.test(search.targetSessionId)
      ? { targetSessionId: search.targetSessionId }
      : {}),
    // Set when arriving from a session that an automation started, so the page
    // can reveal that one automation instead of leaving the reader to find it.
    ...(typeof search.taskId === "string" && AUTOMATIONS_SEARCH_UUID.test(search.taskId)
      ? { taskId: search.taskId }
      : {}),
  };
}

// Template ids and source kinds are only shape-checked here; the pages ignore
// one they don't know, so the router never keeps a second list of them.
export const AUTOMATIONS_SEARCH_SLUG = /^[a-z][a-z0-9-]{0,39}$/u;

type NewAutomationSearch = AutomationReturnSearch & {
  template?: string;
  from?: string;
  sourceSessionId?: string;
  /** Start with a trigger on this event source. */
  source?: string;
  /** Each run is a chat with this agent (its "Starts when"). */
  agent?: string;
  /** Start from this one of the agent's suggested triggers. */
  agentTrigger?: number;
  /** Start from this common trigger (`commonAgentTriggers()`). */
  agentCommonTrigger?: CommonAgentTrigger["key"];
  /** Cancel and Save go back to the agent's page. Needs `agent`. */
  returnTo?: "agent";
};

export function newAutomationSearch(search: Record<string, unknown>): NewAutomationSearch {
  return {
    ...automationPageReturn(search),
    // A built-in template's id, or the id of one saved in the workspace.
    ...(typeof search.template === "string" &&
    (AUTOMATIONS_SEARCH_SLUG.test(search.template) || AUTOMATIONS_SEARCH_UUID.test(search.template))
      ? { template: search.template }
      : {}),
    ...(typeof search.from === "string" && AUTOMATIONS_SEARCH_UUID.test(search.from)
      ? { from: search.from }
      : {}),
    ...(typeof search.sourceSessionId === "string" &&
    AUTOMATIONS_SEARCH_UUID.test(search.sourceSessionId)
      ? { sourceSessionId: search.sourceSessionId }
      : {}),
    ...(typeof search.source === "string" && AUTOMATIONS_SEARCH_UUID.test(search.source)
      ? { source: search.source }
      : {}),
    ...(typeof search.agent === "string" && AUTOMATIONS_SEARCH_UUID.test(search.agent)
      ? { agent: search.agent }
      : {}),
    ...(Number.isInteger(Number(search.agentTrigger)) &&
    Number(search.agentTrigger) >= 0 &&
    Number(search.agentTrigger) < 10
      ? { agentTrigger: Number(search.agentTrigger) }
      : {}),
    ...(COMMON_AGENT_TRIGGER_KEYS.some((key) => key === search.agentCommonTrigger)
      ? { agentCommonTrigger: search.agentCommonTrigger as CommonAgentTrigger["key"] }
      : {}),
    ...(search.returnTo === "agent" ? { returnTo: "agent" as const } : {}),
  };
}

export const AGENT_TEMPLATE_KEY = /^[a-z0-9][a-z0-9-]{0,63}$/u;
