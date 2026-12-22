import type { AgentSummary } from "@opengeni/sdk";

/** The agent added from this template: one the reader can edit first. */
export function agentForSetup(
  agents: readonly AgentSummary[],
  setup: { agentTemplateKey: string },
): AgentSummary | null {
  const matches = agents.filter((agent) => agent.templateKey === setup.agentTemplateKey);
  return matches.find((agent) => agent.viewer.canEdit) ?? matches[0] ?? null;
}
