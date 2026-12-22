/**
 * Enable's helpers for a ready-made agent it turns on (the agent added from
 * its template, the trigger it added) and where the retired Get started page's
 * links go now.
 */
import type { AgentSummary, ScheduledTask } from "@opengeni/sdk";

import { enableHref, enableStepOf } from "@/lib/enable-route";

/** The agent added from this template: one the reader can edit first. */
export function agentForSetup(
  agents: readonly AgentSummary[],
  setup: { agentTemplateKey: string },
): AgentSummary | null {
  const matches = agents.filter((agent) => agent.templateKey === setup.agentTemplateKey);
  return matches.find((agent) => agent.viewer.canEdit) ?? matches[0] ?? null;
}

/**
 * The agent's trigger for this setup, whatever its state: on, paused (Turn on
 * resumes it rather than adding another) or none. The same naming rule as the
 * agent page, which names a trigger added from a suggestion after it.
 */
export function setupTriggerTask(
  tasks: readonly ScheduledTask[],
  agentId: string,
  setup: { triggerName: string },
): ScheduledTask | null {
  const matches = tasks.filter(
    (task) => task.agentConfig.agentId === agentId && task.name.endsWith(setup.triggerName),
  );
  return matches.find((task) => task.status === "active") ?? matches[0] ?? null;
}

/**
 * Where Capabilities opens a catalog connector's page, with its Connect
 * button; Capabilities itself when the catalog couldn't be read. With
 * `returnTo`, its back link (and a finished sign-in) returns there.
 */
export function catalogConnectHref(
  workspaceId: string,
  itemId: string | null,
  returnTo?: { path: string; label: string },
): string {
  const page = `/workspaces/${encodeURIComponent(workspaceId)}/plugins`;
  const params = new URLSearchParams();
  if (itemId) params.set("open", `item:${itemId}`);
  if (returnTo) {
    params.set("from", returnTo.path);
    params.set("fromLabel", returnTo.label);
  }
  const search = params.toString();
  return search ? `${page}?${search}` : page;
}

/** The ready-made agent behind each of Get started's former setups (`?setup=`). */
const GET_STARTED_SETUP_TEMPLATES: Readonly<Record<string, string>> = {
  "pr-reviews": "pr-reviewer",
  "issue-triage": "triage",
  "product-analytics": "product-analyst",
};

/**
 * Where a link to the retired Get started page goes (bookmarks, sidebar
 * links, emails). A setup opens its agent's guided setup; a Connect step it
 * was returning to (`?step=`, after a sign-in) continues on Enable, which ran
 * those steps; anything else opens Agents.
 */
export function getStartedRedirectHref(
  workspaceId: string,
  search: { setup?: unknown; step?: unknown },
): string {
  const templateKey =
    typeof search.setup === "string" && Object.hasOwn(GET_STARTED_SETUP_TEMPLATES, search.setup)
      ? GET_STARTED_SETUP_TEMPLATES[search.setup]!
      : null;
  const workspace = `/workspaces/${encodeURIComponent(workspaceId)}`;
  if (!templateKey) return `${workspace}/agents`;
  const step = enableStepOf(search.step);
  if (step) return enableHref(workspaceId, { kind: "agent", templateKey }, step);
  return `${workspace}/agents/setup?template=${encodeURIComponent(templateKey)}`;
}
