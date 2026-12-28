import { z } from "zod";
import { defineSchema } from "../define-schema";
import {
  FIRST_PARTY_MCP_TOOL_ALIASES,
  FIRST_PARTY_MCP_TOOL_ALIAS_NAMES,
  firstPartyMcpToolAliasTarget,
} from "../first-party-tool-aliases";
import type { Permission } from "../permissions";
import {
  FIRST_PARTY_ATTEMPT_TOOL_FAMILY_NAMES,
  FIRST_PARTY_FUNCTION_TOOL_FAMILY_NAMES,
  type ToolFamily,
} from "../product-analytics";

/**
 * Capability-first permissions signed into a session's first-party Opengeni
 * MCP token when a top-level creator does not explicitly narrow them.
 *
 * Keep this contract shared by admission and runtime signing: a worker-signed
 * child whose parent was narrowed must inherit the parent's effective subset,
 * never fall back to a different runtime-local default.
 */
export const DEFAULT_FIRST_PARTY_MCP_PERMISSIONS = [
  "workspace:read",
  "files:upload",
  "files:read",
  "documents:search",
  "scheduled_tasks:manage",
  "scheduled_tasks:run",
  "goals:manage",
  "sessions:read",
  "sessions:create",
  "sessions:control",
  // Read-only connection discovery lets the selected first-party connector
  // tools resolve an already-installed workspace principal. Credentials stay
  // inside the broker and remain subject to each tool's own authorization.
  "connections:read",
  "secrets:list",
  "secrets:use",
  "secrets:write",
  "rigs:use",
  "github:use",
  "artifacts:read",
  "artifacts:publish",
] as const satisfies readonly Permission[];

/**
 * Exact public catalog for tools served by the broad first-party `opengeni`
 * MCP server. Adding a registration does not make it model-visible: the name
 * must be admitted here and selected by the session policy.
 *
 * `files_get_download_url` intentionally is not in this catalog. It belongs to
 * the dedicated `files` MCP server.
 */
export const FIRST_PARTY_MCP_TOOL_NAMES = [
  "set_session_title",
  "set_waiting_on",
  "session_links_add",
  "session_links_remove",
  "notify_user",
  "notification_withdraw",
  "inbox_tidy",
  "call_user",
  "decision_card",
  "task_set",
  "task_read",
  "goal_set",
  "goal_update",
  "goal_progress",
  "wait_for_input",
  "goal_complete",
  "goal_pause",
  "goal_resume",
  "knowledge_search",
  "knowledge_prepare_save",
  "knowledge_get",
  "knowledge_browse",
  "knowledge_save",
  "knowledge_retain_file",
  "knowledge_retain_message",
  "knowledge_archive",
  "meetings_search",
  "meeting_read",
  "meeting_notes_save",
  "meeting_update",
  "instruction_policy_save",
  "instruction_policy_get",
  "memory_search",
  "memory_save",
  "memory_correct",
  "preference_registry_summary",
  "preference_registry_get",
  "task_notes_list",
  "task_note_save",
  "task_note_archive",
  "task_note_replace",
  "work_claim_upsert",
  "work_claim_release",
  "knowledge_propose",
  "knowledge_correct",
  "task_note_promote_knowledge",
  "task_note_promote_instruction_policy",
  "task_note_promote_preference",
  "instruction_policy_propose",
  "preference_propose",
  "remember",
  "remember_confirm",
  "company_profile_propose",
  "company_profile_confirm",
  "sandboxes_list",
  "sandbox_attach",
  "sandbox_swap",
  "run_on",
  "sandbox_provision",
  "connected_machine_remove",
  "connected_machine_enroll_token",
  "connected_machine_enable_screen_control",
  "project_list",
  "project_get",
  "project_create",
  "project_update",
  "project_reorder",
  "project_delete",
  "session_set_project",
  "sidebar_layout_get",
  "sidebar_layout_update",
  "admin_actions_search",
  "admin_action_describe",
  "admin_action_call",
  "rig_list",
  "rig_get",
  "rig_propose_change",
  "rig_verify",
  "rig_promote",
  "sessions_list",
  "session_get",
  "session_set_model",
  "session_events",
  "session_wait",
  "command_wait",
  "command_read",
  "session_create",
  "session_queue_message",
  "session_send_message",
  "session_message_status",
  "session_target_get",
  "session_target_set",
  "session_pause",
  "session_resume",
  "session_steer",
  "session_human_input_respond",
  "set_other_session_title",
  "bot_template_save",
  "agent_setup_plan_save",
  "interaction_discover",
  "browser_open",
  "browser_tabs",
  "browser_observe",
  "browser_read",
  "browser_screenshot",
  "browser_act",
  "browser_clipboard",
  "browser_debug",
  "browser_downloads",
  "browser_download_save",
  "browser_record",
  "browser_auth",
  "interaction_request_human",
  "browser_identity",
  "browser_publish",
  "browser_lifecycle",
  "computer_open",
  "computer_targets",
  "computer_observe",
  "computer_clipboard",
  "computer_act",
  "computer_lifecycle",
  "excel_run",
  "secret_search",
  "secret_save",
  "secret_get",
  "secret_move",
  "secret_delete",
  "secret_profile_get",
  "secret_profile_set",
  "variable_set_list",
  "environment_list",
  "variable_set_get_variable",
  "variable_set_set_variable",
  "environment_set_variable",
  "capability_catalog_search",
  "capability_authorization_request",
  "custom_mcp_setup_request",
  "github_connect_link",
  "github_repositories_list",
  "github_repository_attach",
  "social_connections_list",
  "social_posts_recent",
  "social_daily_analysis_context",
  "social_search_live",
  "social_mentions_live",
  "social_thread_fetch",
  "social_posts_sync",
  "social_post_reply",
  "x_accounts_list",
  "x_search_live",
  "x_mentions_live",
  "x_thread_fetch",
  "x_posts_sync",
  "x_post_reply",
  "reddit_accounts_list",
  "reddit_search_live",
  "reddit_mentions_live",
  "reddit_thread_fetch",
  "reddit_posts_sync",
  "reddit_post_reply",
  "scheduled_tasks_list",
  "scheduled_tasks_get",
  "scheduled_tasks_create",
  "scheduled_tasks_update",
  "scheduled_tasks_pause",
  "scheduled_tasks_resume",
  "scheduled_tasks_trigger",
  "scheduled_tasks_delete",
  "scheduled_task_runs_list",
  "event_sources_list",
  "events_get",
  "event_sources_create_webhook",
  "event_sources_update",
  "event_sources_delete",
  "slack_bot_list_channels",
  "slack_bot_search",
  "slack_bot_channel_history",
  "slack_bot_thread_replies",
  "slack_bot_list_users",
  "slack_bot_list_files",
  "slack_bot_file_info",
  "slack_bot_file_content",
  "slack_bot_upload_file",
  "slack_bot_post_message",
  "slack_bot_delete_message",
  "slack_bot_prepare_message",
  "slack_bot_send_prepared_message",
  "slack_agent_handoff",
  "slack_agent_suggest",
  "slack_agent_chats",
  "slack_agent_propose",
  "fiken_companies_list",
  "fiken_contacts_list",
  "fiken_contact_create",
  "fiken_products_list",
  "fiken_invoices_list",
  "fiken_invoice_get",
  "fiken_invoice_draft_create",
  "fiken_bank_accounts_list",
  "fiken_purchases_list",
  "fiken_sales_list",
  "atlassian_sources_list",
  "atlassian_search",
  "atlassian_get",
  "artifacts_list",
  "artifacts_get_source",
  "artifacts_prepare_upload",
  "artifacts_create",
  "artifacts_publish",
  "artifacts_rollback",
  "artifacts_archive",
  "artifacts_restore",
  "app_data_describe",
  "app_data_define_collection",
  "app_data_set_audience",
  "app_data_query",
  "app_data_write",
  "app_data_import",
  "app_data_export",
  "app_data_reset",
  "app_sync_save",
  "app_sync_list",
  "app_sync_delete",
  "app_sync_run",
  "app_sync_opt_in",
  "app_webhook_save",
  "app_webhook_list",
  "app_webhook_delete",
  "app_server_runs",
  "app_server_run",
  "app_files_list",
  "app_files_upload",
  "app_files_delete",
  "app_publication_get",
  "app_publication_update",
  "app_publication_apply_fix",
  "app_hostname_check",
  "app_sql_inspect",
  "app_sql_enable",
  "app_sql_migrate",
  "app_sql_define_query",
  "app_sql_query",
  "app_sql_run",
  "app_sql_execute",
  "app_sql_export",
  "app_sql_import",
  "app_sql_reset",
  "app_export",
  "app_install",
  "app_upgrade",
  "sandbox_file_publish",
  "editable_artifact_list",
  "editable_artifact_create",
  "editable_artifact_import",
  "editable_artifact_get",
  "editable_artifact_inspect",
  "editable_artifact_apply",
  "editable_artifact_export",
  "editable_artifact_export_status",
  // Former names of the app_* tools (FIRST_PARTY_MCP_TOOL_ALIASES): stored
  // selections and callers built before the rename still parse and run them.
  "site_data_describe",
  "site_data_define_collection",
  "site_data_query",
  "site_data_write",
  "site_data_import",
  "site_data_export",
  "site_data_reset",
  "site_files_list",
  "site_files_upload",
  "site_files_delete",
  "site_publication_get",
  "site_publication_update",
  "site_publication_apply_fix",
  "site_hostname_check",
  "site_sql_inspect",
  "site_sql_enable",
  "site_sql_migrate",
  "site_sql_define_query",
  "site_sql_query",
  "site_sql_run",
  "site_sql_execute",
  "site_sql_export",
  "site_sql_import",
  "site_sql_reset",
] as const;

export const FirstPartyMcpToolName = /* @__PURE__ */ defineSchema(() =>
  z.enum(FIRST_PARTY_MCP_TOOL_NAMES),
);

export type FirstPartyMcpToolName = z.infer<typeof FirstPartyMcpToolName>;

/** The tools of tasks between chats (docs/design/agent-tasks.md). */
export const AGENT_TASK_TOOL_NAMES = [
  "task_set",
  "task_read",
] as const satisfies readonly FirstPartyMcpToolName[];

/**
 * First-party interaction tools executed inside the frozen attempt rather than
 * registered on the remote `opengeni` MCP server. They still belong to the
 * same user-selectable first-party catalog and use the same attempt executor.
 */
export const FIRST_PARTY_IN_PROCESS_TOOL_NAMES = [
  "interaction_discover",
  "browser_open",
  "browser_tabs",
  "browser_observe",
  "browser_read",
  "browser_screenshot",
  "browser_act",
  "browser_clipboard",
  "browser_debug",
  "browser_downloads",
  "browser_download_save",
  "browser_record",
  "browser_auth",
  "interaction_request_human",
  "browser_identity",
  "browser_publish",
  "browser_lifecycle",
  "computer_open",
  "computer_targets",
  "computer_observe",
  "computer_clipboard",
  "computer_act",
  "computer_lifecycle",
] as const satisfies readonly FirstPartyMcpToolName[];

const FIRST_PARTY_IN_PROCESS_TOOL_NAME_SET = new Set<FirstPartyMcpToolName>(
  FIRST_PARTY_IN_PROCESS_TOOL_NAMES,
);

/**
 * Names accepted for stored-selection compatibility but intentionally omitted
 * from the remote first-party `opengeni` MCP server.
 *
 * `slack_bot_post_message` cannot accept a model/caller-supplied UUID as a
 * trustworthy logical-delivery identity. Server-owned Slack delivery paths
 * call the internal client directly with their own durable operation IDs.
 */
export const RETIRED_AGENT_LEARNING_TOOL_NAMES = [
  "memory_search",
  "memory_save",
  "memory_correct",
  "knowledge_propose",
  "knowledge_correct",
  "task_note_promote_instruction_policy",
  "task_note_promote_preference",
  "instruction_policy_propose",
  "preference_propose",
  "remember",
  "remember_confirm",
  // The organization profile (identity and mission) is retired; workspace
  // instructions carry standing guidance instead.
  "company_profile_propose",
  "company_profile_confirm",
] as const satisfies readonly FirstPartyMcpToolName[];

const retiredLearningTools = new Set<FirstPartyMcpToolName>(RETIRED_AGENT_LEARNING_TOOL_NAMES);

/**
 * Variable-set tools replaced by the `secret_*` tools (vaults). Stored tool
 * selections naming them still parse and select their successor; the remote
 * server never registers them.
 */
export const RETIRED_SECRET_TOOL_NAMES = [
  "variable_set_list",
  "environment_list",
  "variable_set_get_variable",
  "variable_set_set_variable",
  "environment_set_variable",
] as const satisfies readonly FirstPartyMcpToolName[];

const retiredSecretTools = new Set<FirstPartyMcpToolName>(RETIRED_SECRET_TOOL_NAMES);

/**
 * Session tools renamed so an agent's two ways of messaging a session read
 * like a person's Queue and Steer. Stored tool selections naming the old name
 * still parse and select its successor; the remote server never registers the
 * old name, so it is not an alias a model can call.
 */
export const RETIRED_SESSION_TOOL_NAMES = [
  "session_send_message",
] as const satisfies readonly FirstPartyMcpToolName[];

const retiredSessionTools = new Set<FirstPartyMcpToolName>(RETIRED_SESSION_TOOL_NAMES);

// Every alias and its successor are first-party tool names.
void (FIRST_PARTY_MCP_TOOL_ALIASES satisfies Partial<
  Record<FirstPartyMcpToolName, FirstPartyMcpToolName>
>);

const RETIRED_TOOL_SUCCESSORS = {
  variable_set_list: "secret_search",
  environment_list: "secret_search",
  variable_set_get_variable: "secret_get",
  variable_set_set_variable: "secret_save",
  environment_set_variable: "secret_save",
  session_send_message: "session_queue_message",
  ...FIRST_PARTY_MCP_TOOL_ALIASES,
} as const satisfies Record<
  | (typeof RETIRED_SECRET_TOOL_NAMES)[number]
  | (typeof RETIRED_SESSION_TOOL_NAMES)[number]
  | keyof typeof FIRST_PARTY_MCP_TOOL_ALIASES,
  FirstPartyMcpToolName
>;

/**
 * The current name of a first-party tool that was renamed one-to-one, or
 * undefined. Clients built against an older contract still send the old name;
 * it stands for its successor wherever a selection is checked or stored.
 */
export function renamedFirstPartyMcpToolSuccessor(
  name: FirstPartyMcpToolName,
): FirstPartyMcpToolName | undefined {
  return Object.hasOwn(RETIRED_TOOL_SUCCESSORS, name)
    ? RETIRED_TOOL_SUCCESSORS[name as keyof typeof RETIRED_TOOL_SUCCESSORS]
    : undefined;
}

/** Runtime interpretation only: never rewrite accepted conversation/tool receipts. */
export function currentAgentLearningToolSelection(
  names: readonly FirstPartyMcpToolName[],
): FirstPartyMcpToolName[] {
  const selected = new Set(names);
  if (selected.has("memory_search")) {
    selected.add("knowledge_search");
    selected.add("knowledge_get");
    selected.add("knowledge_browse");
  }
  // The unified writer can create and correct. A legacy create-only or
  // correct-only allowlist does not implicitly gain the other capability.
  if (selected.has("memory_save") && selected.has("memory_correct")) {
    selected.add("knowledge_save");
  }
  if (
    selected.has("instruction_policy_propose") ||
    selected.has("task_note_promote_instruction_policy")
  ) {
    selected.add("instruction_policy_save");
    selected.add("instruction_policy_get");
  }
  for (const [retired, successor] of Object.entries(RETIRED_TOOL_SUCCESSORS)) {
    if (selected.has(retired as FirstPartyMcpToolName)) selected.add(successor);
  }
  return [...selected].filter(
    (name) =>
      !retiredLearningTools.has(name) &&
      !retiredSecretTools.has(name) &&
      !retiredSessionTools.has(name) &&
      firstPartyMcpToolAliasTarget(name) === undefined,
  );
}

const FIRST_PARTY_COMPATIBILITY_ONLY_TOOL_NAMES = [
  "slack_bot_post_message",
  // Keep historical policies parseable without advertising native API execution.
  "atlassian_sources_list",
  "atlassian_search",
  "atlassian_get",
  ...RETIRED_AGENT_LEARNING_TOOL_NAMES,
  ...RETIRED_SECRET_TOOL_NAMES,
  ...RETIRED_SESSION_TOOL_NAMES,
  ...FIRST_PARTY_MCP_TOOL_ALIAS_NAMES,
] as const satisfies readonly FirstPartyMcpToolName[];

const FIRST_PARTY_COMPATIBILITY_ONLY_TOOL_NAME_SET = new Set<FirstPartyMcpToolName>(
  FIRST_PARTY_COMPATIBILITY_ONLY_TOOL_NAMES,
);

/** Exact catalog registered by the remote first-party `opengeni` MCP server. */
export const FIRST_PARTY_REMOTE_MCP_TOOL_NAMES = FIRST_PARTY_MCP_TOOL_NAMES.filter(
  (name) =>
    !FIRST_PARTY_IN_PROCESS_TOOL_NAME_SET.has(name) &&
    !FIRST_PARTY_COMPATIBILITY_ONLY_TOOL_NAME_SET.has(name),
) satisfies readonly FirstPartyMcpToolName[];

const FIRST_PARTY_TOOL_FAMILY_NAME_SET: ReadonlySet<string> = new Set<string>([
  ...FIRST_PARTY_MCP_TOOL_NAMES,
  ...FIRST_PARTY_ATTEMPT_TOOL_FAMILY_NAMES,
  ...FIRST_PARTY_FUNCTION_TOOL_FAMILY_NAMES,
]);

/**
 * Analytics tool family for a tool Opengeni itself defines. Only names from
 * Opengeni's fixed first-party lists qualify; anything else returns null, so a
 * model-invented or third-party name never becomes an exported value.
 */
export function firstPartyToolFamily(toolName: string | null | undefined): ToolFamily | null {
  return typeof toolName === "string" && FIRST_PARTY_TOOL_FAMILY_NAME_SET.has(toolName)
    ? toolName
    : null;
}

/** Authored CodeMode paths for the canonical collaborative artifact surface. */
export const EDITABLE_ARTIFACT_MCP_CODEMODE_PATHS = {
  editable_artifact_list: ["artifacts", "list"],
  editable_artifact_create: ["artifacts", "create"],
  editable_artifact_import: ["artifacts", "import"],
  editable_artifact_get: ["artifacts", "get"],
  editable_artifact_inspect: ["artifacts", "inspect"],
  editable_artifact_apply: ["artifacts", "apply"],
  editable_artifact_export: ["artifacts", "export"],
  editable_artifact_export_status: ["artifacts", "exportStatus"],
} as const satisfies Partial<Record<FirstPartyMcpToolName, readonly [string, string]>>;

/**
 * App actions: what the person could do in the app's pages and settings, run
 * as that person in a session they started themselves. Reads run at once; a
 * change waits for their confirmation in the chat unless the session has full
 * access. Ordinary, selectable tools, never carried into a child session.
 */
export const SESSION_APP_ACTION_TOOL_NAMES = [
  "admin_actions_search",
  "admin_action_describe",
  "admin_action_call",
] as const satisfies readonly FirstPartyMcpToolName[];

export const SESSION_APP_ACTION_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>(
  SESSION_APP_ACTION_TOOL_NAMES,
);

/** @deprecated Renamed to SESSION_APP_ACTION_TOOL_NAMES; these tools no longer need full access. */
export const SESSION_ADMIN_ACCESS_TOOL_NAMES = SESSION_APP_ACTION_TOOL_NAMES;

/** @deprecated Renamed to SESSION_APP_ACTION_TOOL_NAME_SET. */
export const SESSION_ADMIN_ACCESS_TOOL_NAME_SET = SESSION_APP_ACTION_TOOL_NAME_SET;

/**
 * Connector-wide tools are explicit-only except prepared bot sending and the
 * channel and people lists it needs to choose a destination. Ordinary chats may
 * select the bot's explicit channel or person without borrowing a personal
 * account; accepted turn/task policies and permission ceilings remain fixed.
 * The first-party MCP lists the selected bot tools only while the workspace has
 * a Slack bot available, and an attended bot send follows the person's own
 * Slack send permission.
 */
export const DEFAULT_FIRST_PARTY_MCP_TOOLS = FIRST_PARTY_MCP_TOOL_NAMES.filter(
  (name) =>
    !retiredLearningTools.has(name) &&
    !retiredSecretTools.has(name) &&
    !retiredSessionTools.has(name) &&
    firstPartyMcpToolAliasTarget(name) === undefined &&
    !name.startsWith("social_") &&
    !name.startsWith("x_") &&
    !name.startsWith("reddit_") &&
    (!name.startsWith("slack_bot_") ||
      name === "slack_bot_list_channels" ||
      name === "slack_bot_list_users" ||
      name === "slack_bot_prepare_message" ||
      name === "slack_bot_send_prepared_message") &&
    // Only chats started from Slack in an installation with Slack agents get these.
    !name.startsWith("slack_agent_") &&
    // Only a ready-made agent's setup chat lists it, whatever the selection.
    name !== "agent_setup_plan_save" &&
    // Only a workspace that turned tasks on has them, whatever the selection.
    !(AGENT_TASK_TOOL_NAMES as readonly string[]).includes(name) &&
    !name.startsWith("fiken_") &&
    !name.startsWith("atlassian_"),
) satisfies readonly FirstPartyMcpToolName[];

export function prefixedMcpToolName(registryId: string, toolName: string): string {
  return `${registryId}__${toolName}`;
}
