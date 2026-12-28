import type { SkillOwnerFilter } from "../skills-panel";

/** About 30 popular providers before search; the registry long tail needs a search. */
export const POPULAR_LIMIT = 30;

/** The catalog's search and the Skills owner filter, kept in the address. */
export const CAPABILITIES_LIST_PARAMS = ["q", "owner"] as const;

export function skillOwnerFilterOf(value: string): SkillOwnerFilter {
  return value === "mine" || value === "workspace" || value === "organization" ? value : "all";
}

/** Row copy for integrations whose adapter description is written for the page, not the row. */
export const INTEGRATION_ROW_COPY: Record<string, string> = {
  github: "Work on repositories, issues, and pull requests.",
  "google-drive": "Let agents read the Drive folders you choose.",
};

/** One row per provider: the outcome sentence for providers with several modes. */
export const SERVICE_ROW_COPY: Record<string, string> = {
  slack: "Chat with Opengeni in Slack, or let it read and send messages as you.",
  atlassian: "Read and update the issues and pages you can already see.",
};

/** The modes of a multi-mode provider, as outcomes. Keyed by service, then option id. */
export function providerModeCopy(
  serviceId: string,
  optionName: string,
): { title: string; description: string } | null {
  if (serviceId === "slack") {
    return optionName === "Opengeni bot"
      ? {
          title: "Add Opengeni to Slack",
          description: "Everyone can mention or message Opengeni in your Slack workspace.",
        }
      : {
          title: "Connect your own Slack",
          description: "Agents read and send messages as you. Only work you start can use it.",
        };
  }
  if (serviceId === "atlassian") {
    return {
      title: "Let agents work in Jira and Confluence",
      description: "Read and update the issues and pages you can already see in Atlassian.",
    };
  }
  return null;
}
