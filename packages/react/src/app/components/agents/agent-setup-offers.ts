/**
 * The ready-made agents a workspace is offered (those nobody here added
 * yet) and where each one's guided setup opens. Light on purpose: New
 * session reads it to decide whether its suggestions show, before their
 * cards load.
 */
import { useCallback, useMemo } from "react";
import type { AgentTemplate } from "@opengeni/contracts";

import { useAppContext } from "../../app-context";
import { useSharedQuery } from "../../lib/shared-query";

/** Where a setup opens: a ready-made agent's, or one described in words. */
export function agentSetupHref(
  workspaceId: string,
  subject: { template: string } | { describe: string },
): string {
  const query =
    "template" in subject
      ? `template=${encodeURIComponent(subject.template)}`
      : `describe=${encodeURIComponent(subject.describe)}`;
  return `/workspaces/${encodeURIComponent(workspaceId)}/agents/setup?${query}`;
}

export function viewerTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** The shared-query prefix of every read here; invalidated when an agent is added. */
export const AGENT_SETUP_QUERY = "agent-setup";

export interface ReadyMadeOffers {
  /** Every ready-made agent, in gallery order; null while loading. */
  templates: AgentTemplate[] | null;
  /** The agent added from each template here, by template key; null when that can't be read. */
  added: ReadonlyMap<string, string> | null;
  /** Ready-made agents nobody here added yet; null until both reads are in. */
  offered: AgentTemplate[] | null;
}

/**
 * The ready-made agents and which are already added here, shared by Agents,
 * New agent and New session, so each paints from the same read and none
 * shows a card that then disappears.
 */
export function useReadyMadeOffers(workspaceId: string, enabled = true): ReadyMadeOffers {
  const { client } = useAppContext();
  const loadTemplates = useCallback(
    async () => await client.listAgentTemplates(workspaceId),
    [client, workspaceId],
  );
  const loadAdded = useCallback(
    async () =>
      (await client.listAgents(workspaceId)).flatMap((agent) =>
        agent.templateKey ? [[agent.templateKey, agent.id] as const] : [],
      ),
    [client, workspaceId],
  );
  const templates = useSharedQuery(
    client,
    [AGENT_SETUP_QUERY, "templates", workspaceId],
    loadTemplates,
    {
      enabled,
      staleTimeMs: 0,
    },
  );
  const added = useSharedQuery(client, [AGENT_SETUP_QUERY, "added", workspaceId], loadAdded, {
    enabled,
    staleTimeMs: 0,
  });
  return useMemo(() => {
    // An older server without ready-made agents offers none.
    const list = templates.data ?? (templates.error ? [] : null);
    const keys = added.data ? new Map(added.data) : null;
    const known = added.data !== null || added.error !== null;
    return {
      templates: list,
      added: keys,
      offered:
        list === null || !known
          ? null
          : keys
            ? list.filter((template) => !keys.has(template.key))
            : [],
    };
  }, [added.data, added.error, templates.data, templates.error]);
}

/**
 * The ready-made agents Agents, New agent and New session feature, in order.
 * The others stay available: an agent added from one stays, and its setup
 * link (`/agents/setup?template=<key>`) still opens.
 */
export const FEATURED_READY_MADE_AGENTS = [
  "pr-reviewer",
  "optimizer",
  "incident-responder",
] as const;

/**
 * Whether New session suggests ready-made agents: in Opengeni's own app
 * only, for whoever can add one. A host that embeds Opengeni decides its
 * suggestions (an empty list shows none), and its chat pages don't open
 * Agents.
 */
export function newSessionSuggestsAgents(input: {
  starters: boolean;
  hostStarters: readonly unknown[] | undefined;
  embedded: boolean;
  simplifiedInterface: boolean;
  canCreate: boolean;
}): boolean {
  return (
    input.starters &&
    input.hostStarters === undefined &&
    !input.embedded &&
    !input.simplifiedInterface &&
    input.canCreate
  );
}

/**
 * Whether New session's heading holds its place, unseen, so it never jumps:
 * while it isn't known yet whether suggestions show, and while their cards
 * load.
 */
export function newSessionHoldsHeading(input: {
  wanted: boolean;
  suggested: readonly unknown[] | null;
  cardsLoaded: boolean;
}): boolean {
  if (!input.wanted) return false;
  if (input.suggested === null) return true;
  return input.suggested.length > 0 && !input.cardsLoaded;
}

/** One of the featured ready-made agents, which set up through the guided setup chat. */
export function isFeaturedReadyMade(templateKey: string | null | undefined): boolean {
  return (FEATURED_READY_MADE_AGENTS as readonly string[]).includes(templateKey ?? "");
}

/** The featured ready-made agents nobody here added yet, in featured order; null while loading. */
export function featuredReadyMade(
  offered: readonly AgentTemplate[] | null,
): AgentTemplate[] | null {
  if (offered === null) return null;
  return FEATURED_READY_MADE_AGENTS.flatMap((key) => {
    const template = offered.find((entry) => entry.key === key);
    return template ? [template] : [];
  });
}
