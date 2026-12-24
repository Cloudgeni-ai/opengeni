import { type CommonAgentTrigger, commonAgentTriggers } from "@opengeni/contracts";
import type { AutomationTemplate } from "@opengeni/react/automations";
import type { Agent, AgentTemplate } from "@opengeni/sdk";
import type { ScheduleFormMode } from "./types";

/** An agent's suggested trigger as the template a new automation starts from. */
export function agentTriggerTemplate(
  agent: Pick<Agent, "name" | "templateKey">,
  templates: readonly AgentTemplate[],
  index: number | undefined,
  common?: CommonAgentTrigger["key"] | undefined,
): AutomationTemplate | undefined {
  if (common) {
    const found = commonAgentTriggers({ agentName: agent.name }).find(
      (entry) => entry.key === common,
    );
    if (!found) return undefined;
    const suggestion = found.trigger;
    return {
      id: `agent-common-${common}`,
      name: `${agent.name}: ${suggestion.name}`,
      description: suggestion.name,
      instructions: suggestion.instructions,
      schedule: suggestion.schedule,
      triggers: suggestion.triggers,
      when: suggestion.name,
    };
  }
  if (index === undefined || !agent.templateKey) return undefined;
  const suggestion = templates.find((entry) => entry.key === agent.templateKey)?.suggestedTriggers[
    index
  ];
  if (!suggestion) return undefined;
  return {
    id: `agent-${agent.templateKey}-${index}`,
    name: `${agent.name}: ${suggestion.name}`,
    description: suggestion.name,
    instructions: suggestion.instructions,
    schedule: suggestion.schedule,
    triggers: suggestion.triggers,
    when: suggestion.name,
  };
}

/**
 * The agent whose page Cancel and Save go back to: a new automation opened
 * from an agent's page ("Open full form" on Add automation) returns there.
 */
export function scheduleFormReturnAgent(mode: ScheduleFormMode): string | undefined {
  return mode.kind === "create" && mode.returnTo === "agent" ? mode.agentId : undefined;
}
