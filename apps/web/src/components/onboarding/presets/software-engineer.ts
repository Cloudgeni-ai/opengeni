import type { PersonaPreset } from "./types";

/**
 * "For engineering". Not yet a ready-made, so left out: the Deployments app.
 */
export const SOFTWARE_ENGINEER_PRESET: PersonaPreset = {
  group: "Engineering",
  icon: "code",
  agents: [
    // The ready-made agents Agents and New session feature (FEATURED_READY_MADE_AGENTS).
    { key: "pr-reviewer", label: "PR reviewer", icon: "git-pull-request" },
    { key: "optimizer", label: "Optimizer", icon: "rocket" },
    { key: "incident-responder", label: "Incident responder", icon: "megaphone" },
  ],
  apps: [{ key: "work-summary", label: "Work summary", icon: "file-text" }],
  connections: ["GitHub", "Slack", "Linear"],
  rail: {
    top: ["new_session", "agents", "inbox", "apps", "setup"],
    setup: ["automations", "knowledge", "artifacts", "meetings"],
  },
};
