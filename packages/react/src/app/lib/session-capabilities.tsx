import type { FirstPartyMcpToolName } from "@opengeni/contracts";
import { isRetiredNativeAtlassianTool } from "@opengeni/contracts/atlassian-native-retirement";

export type SessionCapabilityGroup = {
  id: string;
  name: string;
  description: string;
  kind: "opengeni" | "connected_app";
  toolIds: FirstPartyMcpToolName[];
};

export type BuiltInMcpCapability = {
  id: "files" | "docs";
  name: string;
  description: string;
};

const BUILT_IN_MCP_CAPABILITIES: Record<BuiltInMcpCapability["id"], BuiltInMcpCapability> = {
  files: {
    id: "files",
    name: "Files",
    description: "Read and publish files selected for the session.",
  },
  docs: {
    id: "docs",
    name: "Documents",
    description: "Search approved documents indexed in this workspace.",
  },
};

/** MCP transports that are native Opengeni capabilities, not connected apps. */
export function builtInMcpCapability(
  server: Readonly<{ id: string }>,
): BuiltInMcpCapability | null {
  return server.id === "files" || server.id === "docs"
    ? BUILT_IN_MCP_CAPABILITIES[server.id]
    : null;
}

type CapabilityGroupDefinition = Omit<SessionCapabilityGroup, "toolIds"> & {
  matches: (tool: FirstPartyMcpToolName) => boolean;
};

const CONNECTED_APP_GROUPS: CapabilityGroupDefinition[] = [
  {
    id: "github",
    name: "GitHub",
    description: "Repository discovery and connection setup.",
    kind: "connected_app",
    matches: (tool) => tool.startsWith("github_"),
  },
  {
    id: "slack",
    name: "Opengeni Slack bot",
    description: "Use the installed bot to read conversations and post as Opengeni.",
    kind: "connected_app",
    matches: (tool) => tool.startsWith("slack_bot_") || tool.startsWith("slack_agent_"),
  },
  {
    id: "social",
    name: "Social accounts",
    description: "Read and work with connected X and Reddit accounts.",
    kind: "connected_app",
    matches: (tool) =>
      tool.startsWith("social_") || tool.startsWith("x_") || tool.startsWith("reddit_"),
  },
  {
    id: "fiken",
    name: "Fiken",
    description: "Customers, products, invoices, purchases, and sales.",
    kind: "connected_app",
    matches: (tool) => tool.startsWith("fiken_"),
  },
  {
    id: "atlassian",
    name: "Jira & Confluence",
    description: "Search approved Jira and Confluence sources.",
    kind: "connected_app",
    matches: (tool) => tool.startsWith("atlassian_"),
  },
];

const OPENGENI_GROUPS: CapabilityGroupDefinition[] = [
  {
    id: "commands",
    name: "Command output",
    description: "Read output and wait for commands already running.",
    kind: "opengeni",
    matches: (tool) => tool === "command_read" || tool === "command_wait",
  },
  {
    id: "knowledge",
    name: "Memory & learning",
    description: "Use durable facts, task notes, preferences, and workspace guidance.",
    kind: "opengeni",
    matches: (tool) =>
      tool.startsWith("memory_") ||
      tool.startsWith("preference_") ||
      tool.startsWith("task_note_") ||
      tool.startsWith("task_notes_") ||
      tool.startsWith("knowledge_") ||
      tool.startsWith("instruction_policy_") ||
      tool.startsWith("remember") ||
      tool.startsWith("company_profile_"),
  },
  {
    id: "agents",
    name: "Agents and delegation",
    description: "Set goals, create workers, organize projects, and coordinate sessions.",
    kind: "opengeni",
    matches: (tool) =>
      tool === "set_session_title" ||
      tool === "set_waiting_on" ||
      tool === "set_other_session_title" ||
      tool === "bot_template_save" ||
      tool === "notify_user" ||
      tool === "call_user" ||
      tool === "decision_card" ||
      tool === "task_set" ||
      tool === "task_read" ||
      tool === "notification_withdraw" ||
      tool === "inbox_tidy" ||
      tool === "wait_for_input" ||
      tool.startsWith("goal_") ||
      tool.startsWith("project_") ||
      tool.startsWith("sidebar_layout_") ||
      tool.startsWith("session_") ||
      tool.startsWith("sessions_") ||
      tool.startsWith("work_claim_"),
  },
  {
    id: "interaction",
    name: "Browser and computer",
    description: "Use browser sessions, connected computers, Excel workbooks, and human input.",
    kind: "opengeni",
    matches: (tool) =>
      tool.startsWith("interaction_") ||
      tool.startsWith("browser_") ||
      tool.startsWith("computer_") ||
      tool.startsWith("excel_"),
  },
  {
    id: "secrets",
    name: "Secrets",
    description: "Find saved logins and keys, use them by reference, and save new ones.",
    kind: "opengeni",
    matches: (tool) => tool.startsWith("secret_"),
  },
  {
    id: "meetings",
    name: "Meetings",
    description:
      "Search recorded meetings, read their transcripts, save their notes, rename and share them, and name their speakers.",
    kind: "opengeni",
    matches: (tool) =>
      tool === "meetings_search" ||
      tool === "meeting_read" ||
      tool === "meeting_notes_save" ||
      tool === "meeting_update",
  },
  {
    id: "app-actions",
    name: "Settings in chat",
    description:
      "Do what you could do in settings yourself: invite people, share chats, check your plan, credits and usage, and change preferences. Each change asks you first.",
    kind: "opengeni",
    matches: (tool) => tool === "admin_actions_search" || tool.startsWith("admin_action_"),
  },
  {
    id: "workspace",
    name: "Workspace operations",
    description:
      "Use sandboxes, sandbox environments, variables, automations and their event sources, artifacts, and app data.",
    kind: "opengeni",
    matches: (tool) =>
      tool.startsWith("sandbox") ||
      tool.startsWith("sandboxes_") ||
      tool === "run_on" ||
      tool.startsWith("connected_machine_") ||
      tool.startsWith("rig_") ||
      tool.startsWith("variable_set_") ||
      tool.startsWith("environment_") ||
      tool.startsWith("scheduled_") ||
      tool.startsWith("event_sources_") ||
      tool === "events_get" ||
      tool.startsWith("artifacts_") ||
      tool.startsWith("editable_artifact_") ||
      tool.startsWith("app_data_") ||
      tool.startsWith("app_files_") ||
      tool.startsWith("app_publication_") ||
      tool === "app_hostname_check" ||
      tool.startsWith("app_sql_") ||
      tool.startsWith("app_sync_") ||
      tool.startsWith("app_webhook_") ||
      tool.startsWith("app_server_") ||
      tool === "app_export" ||
      tool === "app_install" ||
      tool === "app_upgrade" ||
      tool.startsWith("site_data_") ||
      tool.startsWith("site_files_") ||
      tool.startsWith("site_publication_") ||
      tool === "site_hostname_check" ||
      tool.startsWith("site_sql_") ||
      tool.startsWith("capability_") ||
      tool === "custom_mcp_setup_request",
  },
];

/**
 * Convert the exact first-party catalog into a small, truthful product model.
 * Every visible tool remains represented. Unknown future tools fall into one
 * final Opengeni group instead of silently disappearing from the picker.
 */
export function sessionCapabilityGroupsFor(
  tools: ReadonlyArray<{ id: FirstPartyMcpToolName }>,
): SessionCapabilityGroup[] {
  const unmatched = new Set(
    tools.filter((tool) => !isRetiredNativeAtlassianTool(tool.id)).map((tool) => tool.id),
  );
  const groups = [...OPENGENI_GROUPS, ...CONNECTED_APP_GROUPS].flatMap((definition) => {
    const toolIds = [...unmatched].filter(definition.matches);
    for (const tool of toolIds) unmatched.delete(tool);
    return toolIds.length > 0
      ? [
          {
            id: definition.id,
            name: definition.name,
            description: definition.description,
            kind: definition.kind,
            toolIds,
          } satisfies SessionCapabilityGroup,
        ]
      : [];
  });
  if (unmatched.size > 0) {
    groups.push({
      id: "other",
      name: "Other Opengeni actions",
      description: "Additional workspace actions enabled by this deployment.",
      kind: "opengeni",
      toolIds: [...unmatched],
    });
  }
  return groups;
}

export function capabilityGroupSelection(
  group: Pick<SessionCapabilityGroup, "toolIds">,
  selected: ReadonlySet<FirstPartyMcpToolName>,
): "all" | "some" | "none" {
  const selectedCount = group.toolIds.filter((tool) => selected.has(tool)).length;
  if (selectedCount === 0) return "none";
  return selectedCount === group.toolIds.length ? "all" : "some";
}
