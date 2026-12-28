import { isCuaDesktopModelTool } from "../cua-desktop-tools";
import type { FirstPartyMcpToolName } from "../tools/first-party-tools";
import type { SessionToolPolicy, ToolRef } from "../tools/tool-refs";
import {
  type AgentCapabilityId,
  type ResolvedAgentCapabilities,
  agentCapabilityEnabled,
} from "./capabilities";
import type { ResolvedAgentConfig } from "./config";

// ---------------------------------------------------------------------------
// Capability registry
// ---------------------------------------------------------------------------

/** A built-in MCP server's owner: a capability, or pure runtime mechanics. */
export type AgentToolCapability = AgentCapabilityId | "runtime";

/**
 * A first-party tool's owner: a capability, pure runtime mechanics, or the
 * attached compute (a managed sandbox or Connected Machine).
 */
export type AgentFirstPartyToolOwner = AgentToolCapability | "sandbox";

/** Owners no capability toggles: the runtime or the attached compute derives them. */
export function isDerivedAgentToolOwner(
  owner: AgentFirstPartyToolOwner,
): owner is "runtime" | "sandbox" {
  return owner === "runtime" || owner === "sandbox";
}

/**
 * Exhaustive map from every `FIRST_PARTY_MCP_TOOL_NAMES` entry to exactly one
 * owner. The `Record` type makes an unmapped new name a compile error, and
 * `agent-config-registry.test.ts` asserts it at runtime too.
 *
 * `runtime` tools are mechanics every agent needs regardless of what it may do:
 * - `wait_for_input`: ends the turn and waits for the next input.
 * - `set_session_title`: session titling.
 * - `capability_authorization_request`: posts a Connect card the person
 *   finishes themselves. It is derived like `wait_for_input`: an agent gets
 *   it whenever it has something the person may have to connect
 *   (`workspaceConnectors` or `workspaceAdmin`; see `connectCards` in
 *   `resolveAgentToolFamilies`). Posting a card is the person's own
 *   connection, not workspace administration, and grants nothing: the card
 *   offers only what the person's own access can finish.
 *
 * `sandbox` tools are derived from attached compute and never toggled:
 * - `command_read` / `command_wait`: read/await the session's own background
 *   commands. A command can only exist on a managed sandbox or Connected
 *   Machine, so a turn with neither attached never receives them.
 */
export const FIRST_PARTY_MCP_TOOL_CAPABILITIES = {
  set_session_title: "runtime",
  // Tracking multi-turn work: who the chat waits on and the things it works
  // on (its Linked panel, with merge wakes). Not runtime mechanics, so a
  // minimal "none" agent carries no extra tools.
  set_waiting_on: "goals",
  session_links_add: "goals",
  session_links_remove: "goals",
  wait_for_input: "runtime",
  capability_authorization_request: "runtime",
  // Reaching the person: a push to the phones of whoever started the session.
  notify_user: "notifications",
  notification_withdraw: "notifications",
  inbox_tidy: "notifications",
  // Ringing the person's phone for a live voice call.
  call_user: "notifications",
  // What the agent needs the person for, in their decision stack.
  decision_card: "notifications",
  // Work given between chats, which the owner is kept going on like a goal.
  task_set: "goals",
  task_read: "goals",
  command_wait: "sandbox",
  command_read: "sandbox",

  goal_set: "goals",
  goal_update: "goals",
  goal_progress: "goals",
  goal_complete: "goals",
  goal_pause: "goals",
  goal_resume: "goals",

  knowledge_search: "knowledge",
  knowledge_prepare_save: "knowledge",
  knowledge_get: "knowledge",
  knowledge_browse: "knowledge",
  knowledge_save: "knowledge",
  knowledge_retain_file: "knowledge",
  // Recorded meetings are part of what the workspace knows.
  meetings_search: "knowledge",
  meeting_read: "knowledge",
  meeting_notes_save: "knowledge",
  meeting_update: "knowledge",
  knowledge_retain_message: "knowledge",
  knowledge_archive: "knowledge",
  instruction_policy_save: "knowledge",
  instruction_policy_get: "knowledge",
  memory_search: "knowledge",
  memory_save: "knowledge",
  memory_correct: "knowledge",
  preference_registry_summary: "knowledge",
  preference_registry_get: "knowledge",
  task_notes_list: "knowledge",
  task_note_save: "knowledge",
  task_note_archive: "knowledge",
  task_note_replace: "knowledge",
  work_claim_upsert: "knowledge",
  work_claim_release: "knowledge",
  knowledge_propose: "knowledge",
  knowledge_correct: "knowledge",
  task_note_promote_knowledge: "knowledge",
  task_note_promote_instruction_policy: "knowledge",
  task_note_promote_preference: "knowledge",
  instruction_policy_propose: "knowledge",
  preference_propose: "knowledge",
  remember: "knowledge",
  remember_confirm: "knowledge",
  company_profile_propose: "knowledge",
  company_profile_confirm: "knowledge",

  sandboxes_list: "workspaceAdmin",
  sandbox_attach: "workspaceAdmin",
  sandbox_swap: "workspaceAdmin",
  run_on: "workspaceAdmin",
  sandbox_provision: "workspaceAdmin",
  connected_machine_remove: "workspaceAdmin",
  connected_machine_enroll_token: "workspaceAdmin",
  connected_machine_enable_screen_control: "workspaceAdmin",
  project_list: "workspaceAdmin",
  project_get: "workspaceAdmin",
  project_create: "workspaceAdmin",
  project_update: "workspaceAdmin",
  project_reorder: "workspaceAdmin",
  project_delete: "workspaceAdmin",
  session_set_project: "workspaceAdmin",
  sidebar_layout_get: "workspaceAdmin",
  sidebar_layout_update: "workspaceAdmin",
  // App actions: run as the person in a chat they started; changes ask first.
  admin_actions_search: "workspaceAdmin",
  admin_action_describe: "workspaceAdmin",
  admin_action_call: "workspaceAdmin",
  rig_list: "workspaceAdmin",
  rig_get: "workspaceAdmin",
  rig_propose_change: "workspaceAdmin",
  rig_verify: "workspaceAdmin",
  rig_promote: "workspaceAdmin",
  secret_search: "secrets",
  secret_save: "secrets",
  secret_get: "secrets",
  secret_move: "secrets",
  secret_delete: "secrets",
  secret_profile_get: "secrets",
  secret_profile_set: "secrets",
  // Retired variable-set names select their secret_* successors.
  variable_set_list: "secrets",
  environment_list: "secrets",
  variable_set_get_variable: "secrets",
  variable_set_set_variable: "secrets",
  environment_set_variable: "secrets",
  capability_catalog_search: "workspaceAdmin",
  custom_mcp_setup_request: "workspaceAdmin",

  sessions_list: "subagents",
  session_get: "subagents",
  session_events: "subagents",
  session_wait: "subagents",
  session_create: "subagents",
  session_queue_message: "subagents",
  session_send_message: "subagents",
  session_message_status: "subagents",
  session_target_get: "subagents",
  session_target_set: "subagents",
  session_pause: "subagents",
  session_resume: "subagents",
  session_steer: "subagents",
  session_human_input_respond: "subagents",
  set_other_session_title: "subagents",
  // Bot templates start new chats, like session_create.
  bot_template_save: "subagents",
  session_set_model: "subagents",
  // Part of a ready-made agent's setup chat, which alone lists it.
  agent_setup_plan_save: "runtime",

  interaction_discover: "browser",
  browser_open: "browser",
  browser_tabs: "browser",
  browser_observe: "browser",
  browser_read: "browser",
  browser_screenshot: "browser",
  browser_act: "browser",
  browser_clipboard: "browser",
  browser_debug: "browser",
  browser_downloads: "browser",
  browser_download_save: "browser",
  browser_record: "browser",
  browser_auth: "browser",
  interaction_request_human: "browser",
  browser_identity: "browser",
  browser_publish: "browser",
  browser_lifecycle: "browser",
  computer_open: "browser",
  computer_targets: "browser",
  computer_observe: "browser",
  computer_clipboard: "browser",
  computer_act: "browser",
  computer_lifecycle: "browser",
  // Office.js in a workbook the person has open with the Opengeni add-in.
  excel_run: "browser",

  github_connect_link: "workspaceConnectors",
  github_repositories_list: "workspaceConnectors",
  github_repository_attach: "workspaceConnectors",
  social_connections_list: "workspaceConnectors",
  social_posts_recent: "workspaceConnectors",
  social_daily_analysis_context: "workspaceConnectors",
  social_search_live: "workspaceConnectors",
  social_mentions_live: "workspaceConnectors",
  social_thread_fetch: "workspaceConnectors",
  social_posts_sync: "workspaceConnectors",
  social_post_reply: "workspaceConnectors",
  x_accounts_list: "workspaceConnectors",
  x_search_live: "workspaceConnectors",
  x_mentions_live: "workspaceConnectors",
  x_thread_fetch: "workspaceConnectors",
  x_posts_sync: "workspaceConnectors",
  x_post_reply: "workspaceConnectors",
  reddit_accounts_list: "workspaceConnectors",
  reddit_search_live: "workspaceConnectors",
  reddit_mentions_live: "workspaceConnectors",
  reddit_thread_fetch: "workspaceConnectors",
  reddit_posts_sync: "workspaceConnectors",
  reddit_post_reply: "workspaceConnectors",
  slack_bot_list_channels: "workspaceConnectors",
  slack_bot_search: "workspaceConnectors",
  slack_bot_channel_history: "workspaceConnectors",
  slack_bot_thread_replies: "workspaceConnectors",
  slack_bot_list_users: "workspaceConnectors",
  slack_bot_list_files: "workspaceConnectors",
  slack_bot_file_info: "workspaceConnectors",
  slack_bot_file_content: "workspaceConnectors",
  slack_bot_upload_file: "workspaceConnectors",
  slack_bot_post_message: "workspaceConnectors",
  slack_bot_delete_message: "workspaceConnectors",
  slack_bot_prepare_message: "workspaceConnectors",
  slack_bot_send_prepared_message: "workspaceConnectors",
  slack_agent_handoff: "workspaceConnectors",
  slack_agent_suggest: "workspaceConnectors",
  slack_agent_chats: "workspaceConnectors",
  slack_agent_propose: "workspaceConnectors",
  fiken_companies_list: "workspaceConnectors",
  fiken_contacts_list: "workspaceConnectors",
  fiken_contact_create: "workspaceConnectors",
  fiken_products_list: "workspaceConnectors",
  fiken_invoices_list: "workspaceConnectors",
  fiken_invoice_get: "workspaceConnectors",
  fiken_invoice_draft_create: "workspaceConnectors",
  fiken_bank_accounts_list: "workspaceConnectors",
  fiken_purchases_list: "workspaceConnectors",
  fiken_sales_list: "workspaceConnectors",
  atlassian_sources_list: "workspaceConnectors",
  atlassian_search: "workspaceConnectors",
  atlassian_get: "workspaceConnectors",

  scheduled_tasks_list: "schedules",
  scheduled_tasks_get: "schedules",
  scheduled_tasks_create: "schedules",
  scheduled_tasks_update: "schedules",
  scheduled_tasks_pause: "schedules",
  scheduled_tasks_resume: "schedules",
  scheduled_tasks_trigger: "schedules",
  scheduled_tasks_delete: "schedules",
  scheduled_task_runs_list: "schedules",
  event_sources_list: "schedules",
  events_get: "schedules",
  event_sources_create_webhook: "schedules",
  event_sources_update: "schedules",
  event_sources_delete: "schedules",

  artifacts_list: "artifacts",
  artifacts_get_source: "artifacts",
  artifacts_prepare_upload: "artifacts",
  artifacts_create: "artifacts",
  artifacts_publish: "artifacts",
  artifacts_rollback: "artifacts",
  artifacts_archive: "artifacts",
  artifacts_restore: "artifacts",
  app_data_describe: "artifacts",
  app_data_define_collection: "artifacts",
  app_data_set_audience: "artifacts",
  app_data_query: "artifacts",
  app_data_write: "artifacts",
  app_data_import: "artifacts",
  app_data_export: "artifacts",
  app_data_reset: "artifacts",
  app_files_list: "artifacts",
  app_files_upload: "artifacts",
  app_files_delete: "artifacts",
  app_publication_get: "artifacts",
  app_publication_update: "artifacts",
  app_publication_apply_fix: "artifacts",
  app_hostname_check: "artifacts",
  app_sql_inspect: "artifacts",
  app_sql_enable: "artifacts",
  app_sql_migrate: "artifacts",
  app_sql_define_query: "artifacts",
  app_sql_query: "artifacts",
  app_sql_run: "artifacts",
  app_sql_execute: "artifacts",
  app_sql_export: "artifacts",
  app_sql_import: "artifacts",
  app_sql_reset: "artifacts",
  // Former names of the app_* tools (FIRST_PARTY_MCP_TOOL_ALIASES).
  site_data_describe: "artifacts",
  site_data_define_collection: "artifacts",
  site_data_query: "artifacts",
  site_data_write: "artifacts",
  site_data_import: "artifacts",
  site_data_export: "artifacts",
  site_data_reset: "artifacts",
  app_sync_save: "artifacts",
  app_sync_list: "artifacts",
  app_sync_delete: "artifacts",
  app_sync_run: "artifacts",
  app_sync_opt_in: "artifacts",
  app_webhook_save: "artifacts",
  app_webhook_list: "artifacts",
  app_webhook_delete: "artifacts",
  app_server_runs: "artifacts",
  app_server_run: "artifacts",
  site_files_list: "artifacts",
  site_files_upload: "artifacts",
  site_files_delete: "artifacts",
  site_publication_get: "artifacts",
  site_publication_update: "artifacts",
  site_publication_apply_fix: "artifacts",
  site_hostname_check: "artifacts",
  app_export: "artifacts",
  app_install: "artifacts",
  app_upgrade: "artifacts",
  site_sql_inspect: "artifacts",
  site_sql_enable: "artifacts",
  site_sql_migrate: "artifacts",
  site_sql_define_query: "artifacts",
  site_sql_query: "artifacts",
  site_sql_run: "artifacts",
  site_sql_execute: "artifacts",
  site_sql_export: "artifacts",
  site_sql_import: "artifacts",
  site_sql_reset: "artifacts",
  sandbox_file_publish: "artifacts",
  editable_artifact_list: "artifacts",
  editable_artifact_create: "artifacts",
  editable_artifact_import: "artifacts",
  editable_artifact_get: "artifacts",
  editable_artifact_inspect: "artifacts",
  editable_artifact_apply: "artifacts",
  editable_artifact_export: "artifacts",
  editable_artifact_export_status: "artifacts",
} as const satisfies Record<FirstPartyMcpToolName, AgentFirstPartyToolOwner>;

/** Owner of a non-MCP tool: a capability, runtime mechanics, or the sandbox. */
export type AgentFunctionToolClass = AgentCapabilityId | "runtime" | "sandbox";

/** Tools served outside the first-party MCP catalog, by the name the model sees. */
export const AGENT_FUNCTION_TOOL_CAPABILITIES = {
  // Web search: the provider-hosted `web_search`/`x_search` tools, or
  // Opengeni's provider-agnostic `web_search` and `web_fetch` function tools
  // (one transport per turn; the capability is the same).
  web_search: "webSearch",
  web_fetch: "webSearch",
  x_search: "webSearch",
  image_generation: "media",
  // Runtime function tools.
  request_human_input: "humanInput",
  list_models: "subagents",
  privacy_facts: "privacyFacts",
  generate_image: "media",
  generate_video: "media",
  get_video_generation_capabilities: "media",
  skill_read: "skills",
  skill_search: "skills",
  skill_checkout: "skills",
  skill_save: "skills",
  skill_install: "skills",
  skill_publish: "skills",
  skill_remove: "skills",
  // Derived from an attached sandbox, never toggled.
  exec_command: "sandbox",
  write_stdin: "sandbox",
  apply_patch: "sandbox",
  view_image: "sandbox",
  repository_skill_read: "sandbox",
  code_search: "sandbox",
  // Derived runtime mechanics: search router, operation recovery, stored
  // tool-result reads and credential renewal.
  tool_search: "runtime",
  tool_list: "runtime",
  tool_invoke: "runtime",
  operation_read: "runtime",
  tool_result_read: "runtime",
  refresh_credentials: "runtime",
  // Excerpts of the chat's voice-call and dictation recordings: never listed,
  // reached by exact name through the search router, and offered only to
  // models that take the modality (see recording-media.ts).
  recording_audio: "runtime",
  recording_frames: "runtime",
} as const satisfies Record<string, AgentFunctionToolClass>;

export type AgentFunctionToolName = keyof typeof AGENT_FUNCTION_TOOL_CAPABILITIES;

/**
 * Which base runtime tools every request of a session carries, frozen per
 * session (`sessions.first_request_tools_revision`, migration 1513) so a
 * running session's tool block never changes. Revision 0, every session that
 * existed before it, keeps `list_models` and `privacy_facts` in every request.
 * From revision 1 those rarely used tools are found through tool search by
 * name like any deferred tool, but only on a turn that has the search router
 * for other tools anyway: they never bring the router on their own.
 * From revision 2 `tool_result_read`, the reader of tool results too large to
 * show whole, is in every request (when the agent allows it) instead of
 * behind tool search, so the note on a cut result names a call the model can
 * make at once. Sessions of revision 0 and 1 keep it deferred.
 */
export const CURRENT_FIRST_REQUEST_TOOLS_REVISION = 2;

export const RARELY_USED_RUNTIME_TOOL_NAMES = [
  "list_models",
  "privacy_facts",
] as const satisfies readonly AgentFunctionToolName[];

/** True when a session of this revision finds the rarely used runtime tools through search. */
export function rarelyUsedRuntimeToolsSearchable(firstRequestToolsRevision: number): boolean {
  return firstRequestToolsRevision >= 1;
}

/** True when every request of a session of this revision carries `tool_result_read`. */
export function toolResultReaderInEveryRequest(firstRequestToolsRevision: number): boolean {
  return firstRequestToolsRevision >= 2;
}

/** True for a rarely used runtime tool (see RARELY_USED_RUNTIME_TOOL_NAMES). */
export function isRarelyUsedRuntimeToolName(name: string): boolean {
  return (RARELY_USED_RUNTIME_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * Value-free snapshot of the adapters actually selected for one runtime build.
 * Undefined means attachment has not been resolved, not that media is absent.
 * Subscription pool readiness is not evidence for either adapter.
 */
export type AgentMediaAttachment = {
  image: "native_hosted" | "provider_adapter" | null;
  video: boolean;
};

export function resolveAgentMediaToolSurface(
  config: ResolvedAgentConfig | null | undefined,
  attachment?: AgentMediaAttachment,
): { toolsKnown: boolean; hosted: AgentFunctionToolName[]; runtime: AgentFunctionToolName[] } {
  if (!resolveAgentToolFamilies(config).media) {
    return { toolsKnown: true, hosted: [], runtime: [] };
  }
  if (!attachment) return { toolsKnown: false, hosted: [], runtime: [] };
  return {
    toolsKnown: true,
    hosted: attachment.image === "native_hosted" ? ["image_generation"] : [],
    runtime: [
      ...(attachment.image === "provider_adapter" ? ["generate_image" as const] : []),
      ...(attachment.video
        ? ["get_video_generation_capabilities" as const, "generate_video" as const]
        : []),
    ],
  };
}

/** Skill tools that only read installed Skills (`skills: "read"`). */
export const AGENT_SKILL_READ_TOOL_NAMES = ["skill_read"] as const;

/** Skill tools that change Skills (`skills: "manage"` only). */
export const AGENT_SKILL_MANAGE_TOOL_NAMES = [
  "skill_search",
  "skill_checkout",
  "skill_save",
  "skill_install",
  "skill_publish",
  "skill_remove",
] as const;

/** Built-in MCP servers that belong to a capability rather than the product. */
export const AGENT_BUILTIN_MCP_SERVER_CAPABILITIES = {
  opengeni: "runtime",
  files: "workspaceFiles",
  docs: "knowledge",
  "google-drive-publishing": "workspaceConnectors",
} as const satisfies Record<string, AgentToolCapability>;

/** Availability narrows configuration; it never grants a disabled capability. */
export type AgentToolEnvironment = {
  /** Explicit product MCPs are independent of ambient workspace connectors. */
  productServerIds?: ReadonlySet<string>;
  unavailable?: readonly AgentCapabilityId[];
  hasSkills?: boolean;
  webSearch?: boolean;
  humanInput?: boolean;
  media?: boolean | undefined;
  hasDeferredTools?: boolean;
  routerInHistory?: boolean;
  /**
   * Whether the turn has a managed sandbox or Connected Machine attached.
   * `false` withholds the `sandbox`-owned first-party tools, which could never
   * find a command; undefined means not yet known and keeps them.
   */
  sandboxAttached?: boolean;
};

/**
 * Runtime mechanics a configured agent receives whenever it has something to
 * wait for (see `resolveAgentToolFamilies().waitForInput`).
 */
export const AGENT_RUNTIME_MECHANIC_TOOL_NAMES = [
  "wait_for_input",
] as const satisfies readonly FirstPartyMcpToolName[];

/**
 * First-party tools the harness itself relies on: goal lifecycle, background
 * command polling, and the session-level wait, plus sandbox_file_publish, the
 * last step of every task that hands the person a file. Hiding any of them
 * behind search spends a model round trip to rediscover the same schema (for
 * a document or spreadsheet the person asked for, one of every six requests).
 * Tools that only some chats can use stay behind search: excel_run, loaded up
 * front in every chat, made agents in chats with no workbook read "here" as
 * an open workbook and probe Excel; an add-in message names the tool, so the
 * agent loads it by exact name when a workbook is there. This is an exact
 * per-tool exception, never the whole `opengeni` catalog, and it never widens
 * authority: only a tool the attempt's prepared server actually listed
 * (selection and permissions already applied) can be visible.
 */
export const HARNESS_CONTROL_FIRST_PARTY_TOOLS = [
  "goal_set",
  "goal_update",
  "goal_complete",
  "goal_pause",
  "goal_resume",
  "command_read",
  "command_wait",
  "wait_for_input",
  "sandbox_file_publish",
] as const satisfies readonly FirstPartyMcpToolName[];

/** First-party tools a configured agent receives whenever compute is attached. */
export const AGENT_SANDBOX_MECHANIC_TOOL_NAMES = [
  "command_read",
  "command_wait",
] as const satisfies readonly FirstPartyMcpToolName[];

/**
 * The one turn-time capability gate. Null means the historical attachment
 * rules, including unconditional Skill tools and router. Resource-derived
 * sandbox tools, product MCPs and runtime mechanics are never toggled; the
 * `sandbox`-owned first-party tools follow `environment.sandboxAttached` for
 * every session, configured or not.
 */
export function resolveAgentToolFamilies(
  config: ResolvedAgentConfig | null | undefined,
  environment: AgentToolEnvironment = {},
) {
  const enabled = (id: AgentCapabilityId): boolean =>
    !config ||
    (agentCapabilityEnabled(config.capabilities, id) &&
      !config.unavailable.includes(id) &&
      !environment.unavailable?.includes(id));
  const webSearch = enabled("webSearch") && environment.webSearch !== false;
  const humanInput = enabled("humanInput") && environment.humanInput !== false;
  const media = enabled("media") && environment.media !== false;
  const skills = !config ? "manage" : enabled("skills") ? config.capabilities.skills : false;
  const sandboxTools = environment.sandboxAttached !== false;
  // Notifications reach the same person a question does, so a workspace or
  // deployment without human input withholds them too.
  const notifications = enabled("notifications") && humanInput;
  // `wait_for_input` resumes the agent when something it started settles. With
  // no compute, no children, no goal, no automations, no browser handoff, no
  // media job and no `run_on` command on another machine (workspaceAdmin),
  // nothing could resume it except its own timeout, so a configured agent does
  // without it. A person needs no wait: an answer to
  // `request_human_input` resumes the paused turn, and a new message starts one.
  const waitForInput =
    !config ||
    sandboxTools ||
    enabled("subagents") ||
    enabled("goals") ||
    enabled("schedules") ||
    enabled("browser") ||
    enabled("workspaceAdmin") ||
    media;
  // A Connect card is for something the agent could use once the person
  // connects it: an integration (`workspaceConnectors`), or anything set up
  // from the integration catalog or the machine list (`workspaceAdmin`). An
  // agent with neither could not use what a card connects.
  const connectCards = enabled("workspaceConnectors") || enabled("workspaceAdmin");
  const allowsFirstPartyTool = (name: FirstPartyMcpToolName): boolean => {
    const owner: AgentFirstPartyToolOwner = FIRST_PARTY_MCP_TOOL_CAPABILITIES[name];
    if (owner === "sandbox") return sandboxTools;
    if (name === "wait_for_input") return waitForInput;
    if (name === "capability_authorization_request") return connectCards;
    if (owner === "notifications") return notifications;
    return owner === "runtime" || enabled(owner);
  };
  return {
    webSearch,
    humanInput,
    notifications,
    waitForInput,
    /** `capability_authorization_request` and its guidance (configured agents only). */
    connectCards,
    media,
    subagents: enabled("subagents"),
    /** Secret references resolve, the secret_* tools and the ask-card secret kind exist. */
    secrets: enabled("secrets"),
    skills,
    router:
      !config || environment.hasDeferredTools === true || environment.routerInHistory === true,
    allowsFirstPartyTool,
    firstPartyTools(names: readonly FirstPartyMcpToolName[]): FirstPartyMcpToolName[] {
      return !config
        ? names.filter(
            (name) => sandboxTools || FIRST_PARTY_MCP_TOOL_CAPABILITIES[name] !== "sandbox",
          )
        : [
            ...new Set([
              ...names.filter(allowsFirstPartyTool),
              ...(waitForInput ? AGENT_RUNTIME_MECHANIC_TOOL_NAMES : []),
              ...(sandboxTools ? AGENT_SANDBOX_MECHANIC_TOOL_NAMES : []),
            ]),
          ];
    },
    allowsFunctionTool(name: string): boolean {
      if (isCuaDesktopModelTool(name))
        return !environment.unavailable?.includes("browser") && enabled("browser");
      if (!config) return true;
      const owner = (AGENT_FUNCTION_TOOL_CAPABILITIES as Record<string, AgentFunctionToolClass>)[
        name
      ];
      if (!owner || owner === "sandbox" || owner === "runtime") return true;
      if (owner === "webSearch") return webSearch;
      if (owner === "humanInput") return humanInput;
      if (owner === "media") return media;
      if (owner === "skills") {
        return (
          skills === "manage" ||
          (skills === "read" && name === "skill_read" && environment.hasSkills === true)
        );
      }
      return enabled(owner);
    },
    allowsMcpServer(id: string): boolean {
      if (!config) return true;
      const owner = (AGENT_BUILTIN_MCP_SERVER_CAPABILITIES as Record<string, AgentToolCapability>)[
        id
      ];
      return owner
        ? owner === "runtime" || enabled(owner)
        : environment.productServerIds?.has(id) === true || enabled("workspaceConnectors");
    },
  };
}

export function firstPartyMcpToolsForCapability(
  capability: AgentCapabilityId,
): FirstPartyMcpToolName[] {
  return (Object.keys(FIRST_PARTY_MCP_TOOL_CAPABILITIES) as FirstPartyMcpToolName[]).filter(
    (tool) => FIRST_PARTY_MCP_TOOL_CAPABILITIES[tool] === capability,
  );
}

/**
 * The effective capabilities of a null-config (legacy) session, used as the
 * ceiling when a child asks for an explicit configuration and when a legacy
 * session converts on its first update. Legacy sessions always carry web
 * search, media, list_models and every Skill tool, so those are on.
 */
export function legacyEffectiveAgentCapabilities(input: {
  firstPartyMcpTools: readonly FirstPartyMcpToolName[];
  tools: readonly ToolRef[];
  toolPolicy: SessionToolPolicy;
  humanInputEnabled: boolean;
  /**
   * The workspace's current omitted-tools default server ids, when known. A
   * workspace-default session only has `files`/`docs`/connectors that are
   * actually defaults; without this the ceiling assumes they are.
   */
  defaultServerIds?: Iterable<string> | undefined;
}): ResolvedAgentCapabilities {
  const selected = new Set<AgentFirstPartyToolOwner>(
    input.firstPartyMcpTools.map((tool) => FIRST_PARTY_MCP_TOOL_CAPABILITIES[tool]),
  );
  const ids = new Set(input.tools.map((tool) => tool.id));
  const tracksDefaults = input.toolPolicy.mode === "workspace_default";
  const excluded = new Set(input.toolPolicy.excludedMcpServerIds ?? []);
  const defaults = input.defaultServerIds ? new Set(input.defaultServerIds) : null;
  const isDefault = (id: string) => defaults === null || defaults.has(id);
  const serverOn = (id: string) =>
    ids.has(id) || (tracksDefaults && !excluded.has(id) && isDefault(id));
  const defaultConnector =
    tracksDefaults &&
    (defaults === null ||
      [...defaults].some(
        (id) => id !== "opengeni" && id !== "files" && id !== "docs" && !excluded.has(id),
      ));
  return {
    webSearch: true,
    humanInput: input.humanInputEnabled,
    notifications: input.humanInputEnabled,
    skills: "manage",
    goals: selected.has("goals"),
    subagents: true,
    knowledge: selected.has("knowledge") || serverOn("docs"),
    schedules: selected.has("schedules"),
    artifacts: selected.has("artifacts"),
    browser: selected.has("browser"),
    // Legacy sessions keep reference resolution on (D25, Q-17).
    secrets: true,
    media: true,
    workspaceFiles: serverOn("files"),
    workspaceConnectors:
      selected.has("workspaceConnectors") ||
      defaultConnector ||
      [...ids].some((id) => id !== "opengeni" && id !== "files" && id !== "docs"),
    workspaceAdmin: selected.has("workspaceAdmin"),
    // Legacy sessions always carried privacy_facts.
    privacyFacts: true,
  };
}
