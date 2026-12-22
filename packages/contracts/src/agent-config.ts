import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
/**
 * Agent configuration: one `agent` object that describes what an Opengeni
 * agent is (identity), how it answers (renderer, instructions alias) and what
 * it can do (capabilities). Capabilities are product words; this module owns
 * the single registry that maps every first-party tool to exactly one of them
 * and the pure resolution shared by every session creator (API, MCP child,
 * Slack, scheduled tasks, automations) and the mid-session update.
 *
 * Invariants:
 * - `"all"` reproduces the creator's legacy tool values exactly: capability
 *   filtering only removes tools of capabilities that are OFF, and every
 *   capability is ON under `"all"` (deployment-disabled capabilities are
 *   reported but never rewrite the stored selection; the runtime enforces them).
 * - A session with no configuration (`null`) keeps byte-identical legacy
 *   behavior; nothing here runs for it.
 * - Children and agent callers may only narrow.
 *
 * This module must not import runtime values from `./index` (the index
 * re-exports it); only types cross that edge.
 */
import { z } from "zod";
import { CUA_DESKTOP_TOOLS, isCuaDesktopModelTool } from "./cua-desktop-tools";
import { FeatureUnavailableReason } from "./inference-residency";
import { VaultPolicy } from "./vaults";
import type { FirstPartyMcpToolName, SessionToolPolicy, ToolRef } from "./index";

export const AGENT_CAPABILITY_IDS = [
  "webSearch",
  "humanInput",
  "notifications",
  "skills",
  "goals",
  "subagents",
  "knowledge",
  "schedules",
  "artifacts",
  "browser",
  "secrets",
  "media",
  "workspaceFiles",
  "workspaceConnectors",
  "workspaceAdmin",
  "privacyFacts",
] as const;
export const AgentCapabilityId = /* @__PURE__ */ defineSchema(() => z.enum(AGENT_CAPABILITY_IDS));
export type AgentCapabilityId = z.infer<typeof AgentCapabilityId>;

/** Boolean capabilities: every capability except the three-state `skills`. */
export type AgentBooleanCapabilityId = Exclude<AgentCapabilityId, "skills">;
export const AGENT_BOOLEAN_CAPABILITY_IDS = AGENT_CAPABILITY_IDS.filter(
  (id): id is AgentBooleanCapabilityId => id !== "skills",
);

/** `read` reads installed Skills; `manage` also saves/installs/publishes/removes. */
export const AgentSkillsCapability = /* @__PURE__ */ defineSchema(() =>
  z.union([z.literal("read"), z.literal("manage"), z.literal(false)]),
);
export type AgentSkillsCapability = z.infer<typeof AgentSkillsCapability>;

export const AgentCapabilityStartingPoint = /* @__PURE__ */ defineSchema(() =>
  z.enum(["all", "none"]),
);
export type AgentCapabilityStartingPoint = z.infer<typeof AgentCapabilityStartingPoint>;

export const AgentCapabilityToggles = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      webSearch: primitives.optionalBoolean,
      humanInput: primitives.optionalBoolean,
      notifications: primitives.optionalBoolean,
      skills: AgentSkillsCapability.optional(),
      goals: primitives.optionalBoolean,
      subagents: primitives.optionalBoolean,
      knowledge: primitives.optionalBoolean,
      schedules: primitives.optionalBoolean,
      artifacts: primitives.optionalBoolean,
      browser: primitives.optionalBoolean,
      secrets: primitives.optionalBoolean,
      media: primitives.optionalBoolean,
      workspaceFiles: primitives.optionalBoolean,
      workspaceConnectors: primitives.optionalBoolean,
      workspaceAdmin: primitives.optionalBoolean,
      privacyFacts: primitives.optionalBoolean,
    })
    .strict(),
);
export type AgentCapabilityToggles = z.infer<typeof AgentCapabilityToggles>;

/**
 * `"all"`: everything this workspace offers (today's behavior). `"none"`: the
 * session's own tools plus essentials (human input and reading Skills). An
 * object starts from one of them and switches individual capabilities.
 */
export const AgentCapabilities = /* @__PURE__ */ defineSchema(() =>
  z.union([
    z.literal("all"),
    z.literal("none"),
    AgentCapabilityToggles.extend({ from: AgentCapabilityStartingPoint }).strict(),
  ]),
);
export type AgentCapabilities = z.infer<typeof AgentCapabilities>;

/** `opengeni` emits `sandbox:`/`artifact:` links and inline visuals; `markdown` does not. */
export const AgentRenderer = /* @__PURE__ */ defineSchema(() => z.enum(["opengeni", "markdown"]));
export type AgentRenderer = z.infer<typeof AgentRenderer>;

export const AGENT_IDENTITY_MAX_CHARACTERS = 8_000;
/** Same bound as `SESSION_INSTRUCTIONS_MAX_CHARACTERS` (asserted by test). */
export const AGENT_INSTRUCTIONS_MAX_CHARACTERS = 65_536;

export const AgentIdentity = /* @__PURE__ */ defineSchema(() =>
  primitives.string.trim().min(1).max(AGENT_IDENTITY_MAX_CHARACTERS),
);

/**
 * How the host wants this chat's automatic titles written, for example "If the
 * messages have no clear language, write the title in Norwegian bokmål." The
 * title request appends it after its fixed rules. Same bound as an identity.
 */
export const AgentTitleInstructions = /* @__PURE__ */ defineSchema(() =>
  primitives.string.trim().min(1).max(AGENT_IDENTITY_MAX_CHARACTERS),
);

/** The request-side agent object. Every field is optional. */
export const AgentConfigRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      capabilities: AgentCapabilities.optional(),
      /** Replaces only Opengeni's identity lines; null selects the default identity. */
      identity: AgentIdentity.nullable().optional(),
      /** Alias of the session `instructions` field (same column, same bound). */
      instructions: primitives.string
        .trim()
        .min(1)
        .max(AGENT_INSTRUCTIONS_MAX_CHARACTERS)
        .optional(),
      renderer: AgentRenderer.optional(),
      /** Added after the automatic title request's fixed rules; null clears it. */
      titleInstructions: AgentTitleInstructions.nullable().optional(),
      /**
       * Lets the agent find and read, as conversation text only, every chat the
       * person its turn acts for can open (`sessions_list`, `session_events`).
       * It widens no other tool, route or scope. For an agent without the
       * session tools: refused while `subagents` is on. Off unless set.
       */
      readChats: primitives.optionalBoolean,
      /**
       * Vaults this session may use (input only, Q-08). Intersected with the
       * parent's policy and any session-level `vaultPolicy`.
       */
      vaultPolicy: VaultPolicy.optional(),
    })
    .strict(),
);
export type AgentConfigRequest = z.infer<typeof AgentConfigRequest>;

/** Workspace "Defaults for new sessions" agent part (no instructions alias). */
export const WorkspaceAgentDefaults = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      capabilities: AgentCapabilities.optional(),
      /**
       * @deprecated Accepted but ignored: new chats no longer take a workspace
       * agent identity. Standing guidance belongs in workspace instructions; a
       * distinct agent gets its own identity through Agents or `agent.identity`.
       */
      identity: AgentIdentity.nullable().optional(),
      renderer: AgentRenderer.optional(),
    })
    .strict(),
);
export type WorkspaceAgentDefaults = z.infer<typeof WorkspaceAgentDefaults>;

export const ResolvedAgentCapabilities = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      webSearch: primitives.boolean,
      humanInput: primitives.boolean,
      notifications: primitives.boolean,
      skills: AgentSkillsCapability,
      goals: primitives.boolean,
      subagents: primitives.boolean,
      knowledge: primitives.boolean,
      schedules: primitives.boolean,
      artifacts: primitives.boolean,
      browser: primitives.boolean,
      secrets: primitives.boolean,
      media: primitives.boolean,
      workspaceFiles: primitives.boolean,
      workspaceConnectors: primitives.boolean,
      workspaceAdmin: primitives.boolean,
      privacyFacts: primitives.boolean,
    })
    .strict(),
);
export type ResolvedAgentCapabilities = z.infer<typeof ResolvedAgentCapabilities>;

export const ResolvedAgentConfigSource = /* @__PURE__ */ defineSchema(() =>
  z.enum(["request", "workspace_default", "deployment_default", "inherited", "legacy_conversion"]),
);
export type ResolvedAgentConfigSource = z.infer<typeof ResolvedAgentConfigSource>;

/**
 * The frozen per-session configuration (`sessions.agent_config`). `capabilities`
 * is the effective map; `unavailable` names capabilities the configuration
 * wanted on but this deployment does not offer (reported off, never widened
 * later without a new resolution).
 */
/**
 * Configurations frozen before a capability existed lack it; stored rows are
 * never rewritten. `secrets` reads as `from === "all"` (Q-17). `notifications`
 * was part of `humanInput` until it was split out, so it reads as the stored
 * `humanInput` and those sessions keep exactly the tools they had.
 * `privacyFacts` was always attached before it became a capability, so it
 * reads as on.
 */
function withStoredLaterCapabilities(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const config = value as { from?: unknown; capabilities?: unknown };
  const capabilities = config.capabilities;
  if (capabilities === null || typeof capabilities !== "object" || Array.isArray(capabilities)) {
    return value;
  }
  const hasSecrets = Object.hasOwn(capabilities, "secrets");
  const hasNotifications = Object.hasOwn(capabilities, "notifications");
  const hasPrivacyFacts = Object.hasOwn(capabilities, "privacyFacts");
  if (hasSecrets && hasNotifications && hasPrivacyFacts) return value;
  return {
    ...config,
    capabilities: {
      ...capabilities,
      ...(hasSecrets ? {} : { secrets: config.from === "all" }),
      ...(hasNotifications
        ? {}
        : { notifications: (capabilities as { humanInput?: unknown }).humanInput === true }),
      ...(hasPrivacyFacts ? {} : { privacyFacts: true }),
    },
  };
}

export const ResolvedAgentConfig = /* @__PURE__ */ defineSchema(() =>
  z.preprocess(
    withStoredLaterCapabilities,
    z
      .object({
        version: z.literal(1),
        from: AgentCapabilityStartingPoint,
        capabilities: ResolvedAgentCapabilities,
        unavailable: z.array(AgentCapabilityId).max(AGENT_CAPABILITY_IDS.length).default([]),
        /**
         * Why each `unavailable` capability is off, keyed by capability. Present
         * whenever `unavailable` is non-empty; absent on historical configurations.
         */
        unavailableReasons: z.partialRecord(AgentCapabilityId, primitives.string).optional(),
        identity: AgentIdentity.nullable(),
        renderer: AgentRenderer,
        source: ResolvedAgentConfigSource,
        /** Absent when the host set none. */
        titleInstructions: AgentTitleInstructions.optional(),
        /** Present only when the host opted in; see `AgentConfigRequest.readChats`. */
        readChats: z.literal(true).optional(),
      })
      .strict(),
  ),
);
export type ResolvedAgentConfig = z.infer<typeof ResolvedAgentConfig>;

/** `PUT /v1/workspaces/:workspaceId/sessions/:sessionId/agent`. Omitted fields keep current values. */
export const UpdateSessionAgentRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      agent: AgentConfigRequest,
      expectedVersion: primitives.positiveInteger,
    })
    .strict(),
);
export type UpdateSessionAgentRequest = z.infer<typeof UpdateSessionAgentRequest>;

/** Client-safe agent-configuration projection. */
export const ClientAgentConfig = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** @deprecated Agent configuration is always on; servers always report `true`. */
      enabled: primitives.boolean,
      /** @deprecated Omitted `agent` always resolves `{ capabilities: "all" }`; always `true`. */
      defaultForNewSessions: primitives.boolean,
      capabilities: z.array(
        z
          .object({
            id: AgentCapabilityId,
            available: primitives.boolean,
            reason: z.string().max(200).optional(),
            /** `region_restricted` when EU-only inference switched it off ("Not supported in EU"). */
            code: FeatureUnavailableReason.optional(),
          })
          .strict(),
      ),
    })
    .strict(),
);
export type ClientAgentConfig = z.infer<typeof ClientAgentConfig>;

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

export function firstPartyMcpToolCapability(tool: FirstPartyMcpToolName): AgentFirstPartyToolOwner {
  return FIRST_PARTY_MCP_TOOL_CAPABILITIES[tool];
}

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

/**
 * The `subagents` tools `agent.readChats` offers instead of that capability. The
 * API serves them such a session for conversation text only.
 */
export const AGENT_READ_CHATS_TOOL_NAMES = [
  "sessions_list",
  "session_events",
] as const satisfies readonly FirstPartyMcpToolName[];

function readChatsAllows(
  config: Pick<ResolvedAgentConfig, "readChats"> | null | undefined,
  name: FirstPartyMcpToolName,
): boolean {
  return (
    config?.readChats === true && (AGENT_READ_CHATS_TOOL_NAMES as readonly string[]).includes(name)
  );
}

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
    return owner === "runtime" || enabled(owner) || readChatsAllows(config, name);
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

/** Product words for UI and docs. Meaning is fixed by the ids. */
export const AGENT_CAPABILITY_DESCRIPTIONS: Readonly<
  Record<AgentCapabilityId, { label: string; description: string }>
> = {
  webSearch: { label: "Web search", description: "Search the public web for current information." },
  humanInput: {
    label: "Ask questions",
    description: "Ask the person for a decision or missing detail.",
  },
  notifications: {
    label: "Notifications",
    description: "Notify the person's phone, call them, and tidy their inbox.",
  },
  skills: {
    label: "Skills",
    description: "Read installed Skills; with manage, also save, install, and publish them.",
  },
  goals: {
    label: "Goals",
    description: "Work toward a goal across many turns, and track linked work and who it waits on.",
  },
  subagents: {
    label: "Subagents",
    description: "Start, message, and follow other sessions; see available models.",
  },
  knowledge: {
    label: "Knowledge",
    description: "Search and save workspace knowledge, task notes, and instructions.",
  },
  schedules: { label: "Automations", description: "Create and manage automations." },
  artifacts: {
    label: "Artifacts and apps",
    description: "Publish files, documents, and apps people can open.",
  },
  browser: { label: "Browser and computer", description: "Use a browser or desktop computer." },
  secrets: {
    label: "Secrets",
    description: "Use saved passwords, keys, and codes by reference, and save new ones.",
  },
  media: { label: "Images and video", description: "Generate images and videos." },
  workspaceFiles: {
    label: "Workspace files",
    description: "Read files uploaded to the workspace.",
  },
  workspaceConnectors: {
    label: "Workspace connectors",
    description: "Use the workspace's connected apps and integrations.",
  },
  workspaceAdmin: {
    label: "Workspace admin",
    description: "Manage projects, rigs, machines, and connector setup.",
  },
  privacyFacts: {
    label: "Privacy facts",
    description: "Answer privacy, data-handling, and model questions from this deployment's facts.",
  },
};

// ---------------------------------------------------------------------------
// Prompt modules
// ---------------------------------------------------------------------------

/**
 * Sections of the modular operational contract (sessions with an agent
 * configuration). The order is the composition order. `base_behavior` and
 * `runtime_mechanics` are always present; every other module is included only
 * when its capability or resource is present. The model-context inspector
 * reports them as metadata on the `operational_contract` layer.
 * `workspace_environment` and `attachments` are retired (never rendered) and
 * stay listed only so stored model-context snapshots still parse.
 */
export const AGENT_PROMPT_MODULE_IDS = [
  "base_behavior",
  "runtime_mechanics",
  "renderer_markdown",
  "sandbox",
  "connected_machine",
  "repositories",
  "workspace_environment",
  "rig",
  "artifacts",
  "media",
  "goals",
  "subagents",
  "knowledge",
  "skills",
  "secrets",
  "admin",
  "attachments",
  "unattended",
] as const;
export const AgentPromptModuleId = /* @__PURE__ */ defineSchema(() =>
  z.enum(AGENT_PROMPT_MODULE_IDS),
);
export type AgentPromptModuleId = z.infer<typeof AgentPromptModuleId>;

export const AGENT_PROMPT_MODULE_TITLES: Readonly<Record<AgentPromptModuleId, string>> = {
  base_behavior: "Base behavior",
  runtime_mechanics: "Runtime mechanics",
  renderer_markdown: "Markdown rendering",
  sandbox: "Sandbox",
  connected_machine: "Connected Machine",
  repositories: "Repositories and Git",
  workspace_environment: "Workspace environment",
  rig: "Sandbox environment",
  artifacts: "Documents, files, and visuals",
  media: "Images and video",
  goals: "Goals",
  subagents: "Session coordination",
  knowledge: "Knowledge",
  skills: "Skills",
  secrets: "Secrets",
  admin: "Integration setup",
  attachments: "Attached files",
  unattended: "Unattended session",
};

/** The prompt module each capability owns; capabilities absent here own none. */
export const AGENT_CAPABILITY_PROMPT_MODULES: Readonly<
  Partial<Record<AgentCapabilityId, readonly AgentPromptModuleId[]>>
> = {
  artifacts: ["artifacts"],
  media: ["media"],
  goals: ["goals"],
  subagents: ["subagents"],
  knowledge: ["knowledge"],
  skills: ["skills"],
  secrets: ["secrets"],
  workspaceAdmin: ["admin"],
};

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

export const AgentConfigErrorCode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["agent_capability_unavailable", "agent_config_conflict", "agent_config_widening"]),
);
export type AgentConfigErrorCode = z.infer<typeof AgentConfigErrorCode>;

/** Typed resolution failure. Transports render it as 422 with `details.code`. */
export class AgentConfigError extends Error {
  readonly code: AgentConfigErrorCode;
  readonly capability: AgentCapabilityId | undefined;

  constructor(code: AgentConfigErrorCode, message: string, capability?: AgentCapabilityId) {
    super(message);
    this.name = "AgentConfigError";
    this.code = code;
    this.capability = capability;
  }
}

export function isAgentConfigError(error: unknown): error is AgentConfigError {
  return error instanceof AgentConfigError;
}

const SKILLS_RANK: Record<string, number> = { false: 0, read: 1, manage: 2 };
function skillsRank(value: AgentSkillsCapability): number {
  return SKILLS_RANK[String(value)] ?? 0;
}

export function allAgentCapabilities(): ResolvedAgentCapabilities {
  return {
    webSearch: true,
    humanInput: true,
    notifications: true,
    skills: "manage",
    goals: true,
    subagents: true,
    knowledge: true,
    schedules: true,
    artifacts: true,
    browser: true,
    secrets: true,
    media: true,
    workspaceFiles: true,
    workspaceConnectors: true,
    workspaceAdmin: true,
    privacyFacts: true,
  };
}

/** `"none"`: the session's own tools plus the essentials. */
export function noneAgentCapabilities(): ResolvedAgentCapabilities {
  return {
    webSearch: false,
    humanInput: true,
    notifications: false,
    skills: "read",
    goals: false,
    subagents: false,
    knowledge: false,
    schedules: false,
    artifacts: false,
    browser: false,
    secrets: false,
    media: false,
    workspaceFiles: false,
    workspaceConnectors: false,
    workspaceAdmin: false,
    privacyFacts: false,
  };
}

/**
 * The starting point of a saved request: a workspace default or a schedule's
 * stored request. Saved requests keep the meaning they had before
 * `notifications` and `privacyFacts` existed: under "none", notifications came
 * with human input and privacy facts were always attached. A request sent with
 * a session create starts from `noneAgentCapabilities()`.
 */
export function savedRequestBaseCapabilities(
  from: AgentCapabilityStartingPoint,
): ResolvedAgentCapabilities {
  return from === "all"
    ? allAgentCapabilities()
    : { ...noneAgentCapabilities(), notifications: true, privacyFacts: true };
}

export function agentCapabilityEnabled(
  capabilities: ResolvedAgentCapabilities,
  id: AgentCapabilityId,
): boolean {
  return id === "skills" ? capabilities.skills !== false : capabilities[id] === true;
}

/** Clamp `value` to `ceiling` (children and agent callers never widen). */
export function intersectAgentCapabilities(
  value: ResolvedAgentCapabilities,
  ceiling: ResolvedAgentCapabilities,
): ResolvedAgentCapabilities {
  const next = { ...value };
  for (const id of AGENT_BOOLEAN_CAPABILITY_IDS) {
    next[id] = value[id] && ceiling[id];
  }
  next.skills =
    skillsRank(value.skills) <= skillsRank(ceiling.skills) ? value.skills : ceiling.skills;
  return next;
}

/** First capability `value` enables beyond `ceiling`, or null. */
export function agentCapabilityWidening(
  value: ResolvedAgentCapabilities,
  ceiling: ResolvedAgentCapabilities,
): AgentCapabilityId | null {
  for (const id of AGENT_CAPABILITY_IDS) {
    if (id === "skills") {
      if (skillsRank(value.skills) > skillsRank(ceiling.skills)) return id;
    } else if (value[id] && !ceiling[id]) {
      return id;
    }
  }
  return null;
}

function normalizeCapabilities(capabilities: AgentCapabilities): {
  from: AgentCapabilityStartingPoint;
  toggles: AgentCapabilityToggles;
} {
  if (capabilities === "all" || capabilities === "none") return { from: capabilities, toggles: {} };
  const { from, ...toggles } = capabilities;
  return { from, toggles };
}

function applyToggles(
  base: ResolvedAgentCapabilities,
  toggles: AgentCapabilityToggles,
): ResolvedAgentCapabilities {
  const next = { ...base };
  for (const id of AGENT_CAPABILITY_IDS) {
    const value = toggles[id];
    if (value === undefined) continue;
    if (id === "skills") next.skills = value as AgentSkillsCapability;
    else next[id] = value as boolean;
  }
  // Notifications were part of human input; switching human input off still
  // switches them off unless the toggles name them.
  if (toggles.humanInput === false && toggles.notifications === undefined) {
    next.notifications = false;
  }
  return next;
}

/** Hard limits: capabilities this deployment does not offer, with a reason. */
export type AgentConfigDeploymentLimits = {
  unavailable: Partial<Record<AgentCapabilityId, string>>;
};

export type AgentConfigCreator =
  | "api"
  | "slack"
  | "scheduled"
  | "automation"
  | "site_auth_maintenance";

/** What the workspace offers when a configuration is being created. */
export type AgentConfigWorkspaceContext = {
  /** Explicit `settings.sessionAgentDefaults`, honored only with admission enabled. */
  defaults: WorkspaceAgentDefaults | null;
  /** Legacy `settings.agentHumanInputEnabled`; false maps to `humanInput: false`. */
  humanInputEnabled: boolean;
};

export type AgentConfigParent =
  | { kind: "configured"; config: ResolvedAgentConfig }
  /** A null-config parent: its current effective capabilities are the ceiling. */
  | { kind: "legacy"; ceiling: ResolvedAgentCapabilities };

export type ResolveAgentConfigInput = {
  creator: AgentConfigCreator;
  /** The request `agent` object; undefined when omitted. */
  request?: AgentConfigRequest | undefined;
  /** The legacy session `instructions` field (alias target). */
  instructions?: string | undefined;
  workspace: AgentConfigWorkspaceContext;
  deployment: AgentConfigDeploymentLimits;
  /** Undefined for a top-level session. */
  parent?: AgentConfigParent | undefined;
  /** Whether the new session carries a goal. */
  goal: boolean;
};

export type ResolveAgentConfigResult = {
  config: ResolvedAgentConfig | null;
  /** The effective session instructions after the alias rule. */
  instructions: string | undefined;
};

function defaultRenderer(creator: AgentConfigCreator): AgentRenderer {
  return creator === "slack" ? "markdown" : "opengeni";
}

function agentConfigFromCapabilities(input: {
  from: AgentCapabilityStartingPoint;
  wanted: ResolvedAgentCapabilities;
  explicitOn: ReadonlySet<AgentCapabilityId>;
  deployment: AgentConfigDeploymentLimits;
  identity: string | null;
  renderer: AgentRenderer;
  source: ResolvedAgentConfigSource;
  titleInstructions?: string | null | undefined;
  readChats?: boolean | undefined;
  inheritedUnavailable?: readonly AgentCapabilityId[] | undefined;
  inheritedUnavailableReasons?: Partial<Record<AgentCapabilityId, string>> | undefined;
}): ResolvedAgentConfig {
  if (input.readChats && input.wanted.subagents) {
    throw new AgentConfigError(
      "agent_config_conflict",
      "agent.readChats is for an agent without the session tools: set capabilities.subagents to false, or leave readChats out and choose the reach of those tools with agentAccess",
      "subagents",
    );
  }
  const capabilities = { ...input.wanted };
  const unavailable = new Set<AgentCapabilityId>(input.inheritedUnavailable ?? []);
  const unavailableReasons: Partial<Record<AgentCapabilityId, string>> = {};
  for (const id of AGENT_CAPABILITY_IDS) {
    const reason = input.deployment.unavailable[id];
    if (reason === undefined || !agentCapabilityEnabled(capabilities, id)) continue;
    if (input.explicitOn.has(id)) {
      throw new AgentConfigError(
        "agent_capability_unavailable",
        `agent capability ${id} is not available on this deployment: ${reason}`,
        id,
      );
    }
    unavailable.add(id);
    if (id === "skills") capabilities.skills = false;
    else capabilities[id] = false;
  }
  for (const id of unavailable) {
    unavailableReasons[id] =
      input.deployment.unavailable[id] ??
      input.inheritedUnavailableReasons?.[id] ??
      "not available in the inherited configuration";
    if (id === "skills") capabilities.skills = false;
    else capabilities[id] = false;
  }
  return {
    version: 1,
    from: input.from,
    capabilities,
    unavailable: AGENT_CAPABILITY_IDS.filter((id) => unavailable.has(id)),
    ...(unavailable.size > 0 ? { unavailableReasons } : {}),
    identity: input.identity,
    renderer: input.renderer,
    source: input.source,
    ...(input.titleInstructions ? { titleInstructions: input.titleInstructions } : {}),
    ...(input.readChats ? { readChats: true as const } : {}),
  };
}

function explicitOnToggles(toggles: AgentCapabilityToggles): Set<AgentCapabilityId> {
  const on = new Set<AgentCapabilityId>();
  for (const id of AGENT_CAPABILITY_IDS) {
    const value = toggles[id];
    if (value !== undefined && value !== false) on.add(id);
  }
  return on;
}

function resolveInstructionsAlias(
  request: AgentConfigRequest | undefined,
  instructions: string | undefined,
): string | undefined {
  const aliased = request?.instructions;
  if (
    aliased !== undefined &&
    instructions !== undefined &&
    aliased.trim() !== instructions.trim()
  ) {
    throw new AgentConfigError(
      "agent_config_conflict",
      "agent.instructions and instructions are both set and differ; send only one",
    );
  }
  return instructions ?? aliased;
}

/**
 * Resolve the frozen agent configuration for a new session.
 *
 * Order: deployment limits, then the workspace default, then the request, then
 * the parent (children only narrow). An omitted `agent` on a top-level
 * session resolves the workspace default, else `{ capabilities: "all" }`.
 * Returns `config: null` (exact legacy) only under a legacy parent, which
 * keeps its tree legacy, and for site-auth maintenance sessions.
 */
export function resolveAgentConfig(input: ResolveAgentConfigInput): ResolveAgentConfigResult {
  const { request } = input;
  const instructions = resolveInstructionsAlias(request, input.instructions);
  const requestConfigFields =
    request !== undefined &&
    (request.capabilities !== undefined ||
      request.identity !== undefined ||
      request.renderer !== undefined ||
      request.instructions !== undefined ||
      request.titleInstructions !== undefined ||
      request.readChats !== undefined);

  const parent = input.parent;
  const workspaceDefaults = withoutRetiredWorkspaceIdentity(input.workspace.defaults);

  // --- Omitted agent ---------------------------------------------------------
  if (!requestConfigFields) {
    if (parent?.kind === "configured") {
      // `readChats` reads for the person writing in that one chat.
      const { readChats: _readChats, ...inherited } = parent.config;
      return {
        config: withGoalImplication(
          { ...inherited, source: "inherited" },
          input.goal,
          false,
          parent.config.capabilities,
        ),
        instructions,
      };
    }
    if (parent?.kind === "legacy") return { config: null, instructions };
    if (input.creator === "site_auth_maintenance") return { config: null, instructions };
    if (workspaceDefaults) {
      const config = resolveTopLevel(input, workspaceDefaults, "workspace_default");
      return { config, instructions };
    }
    const config = resolveTopLevel(input, { capabilities: "all" }, "deployment_default");
    return { config, instructions };
  }

  // --- Explicit agent ---------------------------------------------------------
  if (!parent) {
    const merged: TopLevelAgentSource = {
      capabilities: request.capabilities ?? workspaceDefaults?.capabilities ?? "all",
      ...(request.identity !== undefined ? { identity: request.identity } : {}),
      ...((request.renderer ?? workspaceDefaults?.renderer)
        ? { renderer: request.renderer ?? workspaceDefaults?.renderer }
        : {}),
      ...(request.titleInstructions ? { titleInstructions: request.titleInstructions } : {}),
      ...(request.readChats ? { readChats: true } : {}),
    };
    return {
      config: resolveTopLevel(input, merged, "request", request.capabilities === undefined),
      instructions,
    };
  }

  const ceiling = parent.kind === "configured" ? parent.config.capabilities : parent.ceiling;
  const parentConfig = parent.kind === "configured" ? parent.config : null;
  const requested = request.capabilities
    ? normalizeCapabilities(request.capabilities)
    : { from: (parentConfig?.from ?? "all") as AgentCapabilityStartingPoint, toggles: {} };
  // `"all"` for a child means the parent's set; `"none"` means the essentials
  // the parent also has. Only explicit toggles can widen, and that is refused.
  const base =
    requested.from === "all"
      ? { ...ceiling }
      : intersectAgentCapabilities(noneAgentCapabilities(), ceiling);
  const wanted = applyToggles(base, requested.toggles);
  const widened = agentCapabilityWidening(wanted, ceiling);
  if (widened) {
    throw new AgentConfigError(
      "agent_config_widening",
      `a child session may only narrow its parent's agent capabilities: ${widened}`,
      widened,
    );
  }
  if (request.readChats) {
    throw new AgentConfigError("agent_config_widening", "a child session can't use readChats");
  }
  const config = agentConfigFromCapabilities({
    from: requested.from,
    wanted,
    explicitOn: explicitOnToggles(requested.toggles),
    deployment: input.deployment,
    identity: request.identity !== undefined ? request.identity : (parentConfig?.identity ?? null),
    renderer: request.renderer ?? parentConfig?.renderer ?? defaultRenderer(input.creator),
    source: "request",
    titleInstructions:
      request.titleInstructions !== undefined
        ? request.titleInstructions
        : parentConfig?.titleInstructions,
    inheritedUnavailable: parentConfig?.unavailable,
    inheritedUnavailableReasons: parentConfig?.unavailableReasons,
  });
  return {
    config: withGoalImplication(config, input.goal, requested.toggles.goals === false, ceiling),
    instructions,
  };
}

/**
 * The workspace default identity is retired: a stored value is ignored, so a
 * new chat gets Opengeni's own identity unless its request names one. Workspace
 * instructions carry standing guidance instead.
 */
function withoutRetiredWorkspaceIdentity(
  defaults: WorkspaceAgentDefaults | null,
): WorkspaceAgentDefaults | null {
  if (!defaults) return null;
  const { identity: _retired, ...rest } = defaults;
  return rest;
}

type TopLevelAgentSource = WorkspaceAgentDefaults & {
  titleInstructions?: string | null | undefined;
  readChats?: boolean | undefined;
};

function resolveTopLevel(
  input: ResolveAgentConfigInput,
  source: TopLevelAgentSource,
  sourceKind: ResolvedAgentConfigSource,
  capabilitiesFromWorkspace = false,
): ResolvedAgentConfig {
  const { from, toggles } = normalizeCapabilities(source.capabilities ?? "all");
  const saved =
    sourceKind === "workspace_default" ||
    capabilitiesFromWorkspace ||
    input.creator === "scheduled";
  const base = saved
    ? savedRequestBaseCapabilities(from)
    : from === "all"
      ? allAgentCapabilities()
      : noneAgentCapabilities();
  // "Everything this workspace offers": a workspace that turned structured
  // human input off keeps it off unless a toggle explicitly asks for it.
  if (!input.workspace.humanInputEnabled) {
    base.humanInput = false;
    base.notifications = false;
  }
  const wanted = applyToggles(base, toggles);
  // Turning human input back on in a workspace that switched it off brings its
  // notifications with it, as before they were split out (a saved "none"
  // request starts with notifications on, so it gets them back too).
  if (
    (from === "all" || saved) &&
    toggles.humanInput === true &&
    toggles.notifications === undefined
  ) {
    wanted.notifications = true;
  }
  const explicitGoalsOff = !capabilitiesFromWorkspace && toggles.goals === false;
  const config = agentConfigFromCapabilities({
    from,
    wanted,
    // A workspace default never fails a create: unavailable capabilities it
    // names are reported off instead. Only the request's own toggles are strict.
    explicitOn:
      sourceKind === "request" && !capabilitiesFromWorkspace
        ? explicitOnToggles(toggles)
        : new Set(),
    deployment: input.deployment,
    identity: source.identity ?? null,
    renderer: source.renderer ?? defaultRenderer(input.creator),
    source: sourceKind,
    titleInstructions: source.titleInstructions,
    readChats: source.readChats,
  });
  return withGoalImplication(config, input.goal, explicitGoalsOff, allAgentCapabilities());
}

/** Setting a goal implies `goals`; an explicit `goals: false` with a goal is a conflict. */
function withGoalImplication(
  config: ResolvedAgentConfig,
  goal: boolean,
  explicitGoalsOff: boolean,
  ceiling: ResolvedAgentCapabilities,
): ResolvedAgentConfig {
  if (!goal || config.capabilities.goals) return config;
  if (explicitGoalsOff) {
    throw new AgentConfigError(
      "agent_config_conflict",
      "a session with a goal needs the goals capability; remove goals: false or the goal",
      "goals",
    );
  }
  if (config.unavailable.includes("goals")) return config;
  if (!ceiling.goals) {
    throw new AgentConfigError(
      "agent_config_widening",
      "a child session with a goal needs the goals capability its parent does not have",
      "goals",
    );
  }
  return { ...config, capabilities: { ...config.capabilities, goals: true } };
}

/**
 * Resolve a mid-session update. Omitted fields keep the current values; a
 * legacy (null) session converts from `legacyCeiling` (its current effective
 * state). Agent callers may only narrow.
 */
export function resolveAgentConfigUpdate(input: {
  current: ResolvedAgentConfig | null;
  legacyCeiling: ResolvedAgentCapabilities;
  request: AgentConfigRequest;
  deployment: AgentConfigDeploymentLimits;
  onlyNarrow: boolean;
  /** A parent's configuration or legacy ceiling; children never widen past it. */
  parentCeiling?: ResolvedAgentCapabilities | undefined;
  goal: boolean;
}): ResolvedAgentConfig {
  const current: ResolvedAgentConfig = input.current ?? {
    version: 1,
    from: "all",
    capabilities: { ...input.legacyCeiling },
    unavailable: [],
    identity: null,
    renderer: "opengeni",
    source: "legacy_conversion",
  };
  let wanted = { ...current.capabilities };
  let from = current.from;
  let explicitOn = new Set<AgentCapabilityId>();
  let explicitGoalsOff = false;
  if (input.request.capabilities !== undefined) {
    const normalized = normalizeCapabilities(input.request.capabilities);
    from = normalized.from;
    const base = normalized.from === "all" ? allAgentCapabilities() : noneAgentCapabilities();
    wanted = applyToggles(base, normalized.toggles);
    explicitOn = explicitOnToggles(normalized.toggles);
    explicitGoalsOff = normalized.toggles.goals === false;
    // Starting points are clamped silently to what this session may hold;
    // explicit toggles beyond it are refused below.
    const implicitCeiling = input.onlyNarrow ? current.capabilities : input.parentCeiling;
    if (implicitCeiling) {
      const clamped = intersectAgentCapabilities(wanted, implicitCeiling);
      for (const id of AGENT_CAPABILITY_IDS) {
        if (!explicitOn.has(id)) {
          if (id === "skills") wanted.skills = clamped.skills;
          else wanted[id] = clamped[id];
        }
      }
    }
  }
  for (const [ceiling, who] of [
    [input.onlyNarrow ? current.capabilities : undefined, "an agent may only narrow its session"],
    [input.parentCeiling, "a child session may only narrow its parent's agent capabilities"],
  ] as const) {
    if (!ceiling) continue;
    const widened = agentCapabilityWidening(wanted, ceiling);
    if (widened) {
      throw new AgentConfigError("agent_config_widening", `${who}: ${widened}`, widened);
    }
  }
  if (input.request.readChats && !current.readChats) {
    if (input.onlyNarrow || input.parentCeiling) {
      throw new AgentConfigError(
        "agent_config_widening",
        input.onlyNarrow
          ? "an agent may only narrow its session: readChats"
          : "a child session can't use readChats",
      );
    }
  }
  const config = agentConfigFromCapabilities({
    from,
    wanted,
    explicitOn,
    deployment: input.deployment,
    identity: input.request.identity !== undefined ? input.request.identity : current.identity,
    renderer: input.request.renderer ?? current.renderer,
    source: input.current ? "request" : "legacy_conversion",
    titleInstructions:
      input.request.titleInstructions !== undefined
        ? input.request.titleInstructions
        : current.titleInstructions,
    readChats: input.request.readChats ?? current.readChats,
    // Capabilities a human re-enables are re-checked against the deployment.
    inheritedUnavailable: current.unavailable.filter(
      (id) => input.deployment.unavailable[id] !== undefined,
    ),
    inheritedUnavailableReasons: current.unavailableReasons,
  });
  return withGoalImplication(
    config,
    input.goal,
    explicitGoalsOff,
    input.parentCeiling ?? (input.onlyNarrow ? current.capabilities : allAgentCapabilities()),
  );
}

// ---------------------------------------------------------------------------
// Write-through to the legacy session columns
// ---------------------------------------------------------------------------

/** A capability is filtered out of legacy columns only when the config turns it off itself. */
function capabilityFilteredOut(config: ResolvedAgentConfig, id: AgentCapabilityId): boolean {
  return !agentCapabilityEnabled(config.capabilities, id) && !config.unavailable.includes(id);
}

/**
 * Narrow a creator's first-party selection (its exact legacy value) to the
 * enabled capabilities. `"all"` returns `baseline` unchanged. `explicit`, when
 * the request listed `firstPartyMcpTools` itself, must not name a tool of a
 * capability the configuration turns off.
 */
export function agentConfigFirstPartyMcpTools(
  config: ResolvedAgentConfig,
  baseline: readonly FirstPartyMcpToolName[],
  explicit?: readonly FirstPartyMcpToolName[],
): FirstPartyMcpToolName[] {
  for (const tool of explicit ?? []) {
    const owner: AgentFirstPartyToolOwner = FIRST_PARTY_MCP_TOOL_CAPABILITIES[tool];
    if (
      !isDerivedAgentToolOwner(owner) &&
      capabilityFilteredOut(config, owner) &&
      !readChatsAllows(config, tool)
    ) {
      throw new AgentConfigError(
        "agent_config_conflict",
        `firstPartyMcpTools lists ${tool}, but agent capability ${owner} is off`,
        owner,
      );
    }
  }
  return baseline.filter((tool) => {
    const owner: AgentFirstPartyToolOwner = FIRST_PARTY_MCP_TOOL_CAPABILITIES[tool];
    return (
      isDerivedAgentToolOwner(owner) ||
      !capabilityFilteredOut(config, owner) ||
      readChatsAllows(config, tool)
    );
  });
}

/**
 * First-party tools a capability change adds on top of the current selection:
 * the default-selection tools of every capability that `next` enables and
 * `previous` did not, and `readChats`' two. Unchanged capabilities keep their
 * exact current tools.
 */
export function agentConfigAddedFirstPartyMcpTools(
  previous: ResolvedAgentCapabilities,
  next: ResolvedAgentConfig,
  defaults: readonly FirstPartyMcpToolName[],
): FirstPartyMcpToolName[] {
  return defaults.filter((tool) => {
    const owner: AgentFirstPartyToolOwner = FIRST_PARTY_MCP_TOOL_CAPABILITIES[tool];
    return (
      readChatsAllows(next, tool) ||
      (!isDerivedAgentToolOwner(owner) &&
        !agentCapabilityEnabled(previous, owner) &&
        agentCapabilityEnabled(next.capabilities, owner))
    );
  });
}

export type AgentConfigToolRefsInput = {
  config: ResolvedAgentConfig;
  tools: readonly ToolRef[];
  toolPolicy: SessionToolPolicy;
  /** Product servers: attached to this session or named explicitly by the request. */
  productServerIds: ReadonlySet<string>;
  /** Server ids the request's explicit `tools` named (strict conflict check). */
  explicitServerIds?: ReadonlySet<string>;
};

/**
 * Apply `workspaceFiles`, `knowledge` (the `docs` server) and
 * `workspaceConnectors` to the stored tool refs and policy. A workspace-default
 * policy keeps tracking defaults with `files`/`docs` excluded when their
 * capability is off; with connectors off it becomes an explicit policy holding
 * only product refs (plus enabled built-ins), so no workspace default connector
 * ever reaches the session. `"all"` returns the input unchanged.
 */
export function agentConfigToolRefs(input: AgentConfigToolRefsInput): {
  tools: ToolRef[];
  toolPolicy: SessionToolPolicy;
} {
  const { config } = input;
  const filesOff = capabilityFilteredOut(config, "workspaceFiles");
  const docsOff = capabilityFilteredOut(config, "knowledge");
  const connectorsOff = capabilityFilteredOut(config, "workspaceConnectors");
  for (const id of input.explicitServerIds ?? []) {
    const owner: AgentCapabilityId | null =
      id === "files" ? "workspaceFiles" : id === "docs" ? "knowledge" : null;
    if (owner && capabilityFilteredOut(config, owner)) {
      throw new AgentConfigError(
        "agent_config_conflict",
        `tools lists the ${id} server, but agent capability ${owner} is off`,
        owner,
      );
    }
  }
  const builtinOff = (id: string) => (id === "files" && filesOff) || (id === "docs" && docsOff);
  const isWorkspaceConnector = (id: string) =>
    id !== "opengeni" && id !== "files" && id !== "docs" && !input.productServerIds.has(id);
  let tools = input.tools
    .filter((tool) => !builtinOff(tool.id))
    .map((tool) =>
      config.from === "none" && input.productServerIds.has(tool.id) && tool.eager === undefined
        ? { ...tool, eager: true }
        : tool,
    );
  let toolPolicy: SessionToolPolicy = { ...input.toolPolicy };
  if (connectorsOff) {
    tools = tools.filter((tool) => !isWorkspaceConnector(tool.id));
    if (toolPolicy.mode === "workspace_default") {
      toolPolicy = { mode: "explicit", inheritedFromSessionId: toolPolicy.inheritedFromSessionId };
    }
  } else if (toolPolicy.mode === "workspace_default" && (filesOff || docsOff)) {
    const excluded = new Set(toolPolicy.excludedMcpServerIds ?? []);
    if (filesOff) excluded.add("files");
    if (docsOff) excluded.add("docs");
    toolPolicy = { ...toolPolicy, excludedMcpServerIds: [...excluded].sort() };
  }
  if (
    tools.length === input.tools.length &&
    tools.every((tool, index) => tool === input.tools[index]) &&
    JSON.stringify(toolPolicy) === JSON.stringify(input.toolPolicy)
  ) {
    return { tools: [...input.tools], toolPolicy: input.toolPolicy };
  }
  return { tools, toolPolicy };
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

/**
 * Deployment limits derivable from the deployment's first-party ceiling: a
 * capability whose every first-party tool is outside the allowlist is not
 * offered. Callers add feature flags (for example hosted web search).
 */
export function agentConfigDeploymentLimitsFromAllowlist(
  allowed: readonly FirstPartyMcpToolName[],
  extra: Partial<Record<AgentCapabilityId, string>> = {},
): AgentConfigDeploymentLimits {
  const allowedSet = new Set(allowed);
  const unavailable: Partial<Record<AgentCapabilityId, string>> = {};
  for (const id of AGENT_CAPABILITY_IDS) {
    const tools = firstPartyMcpToolsForCapability(id);
    if (tools.length > 0 && !tools.some((tool) => allowedSet.has(tool))) {
      unavailable[id] = `its tools are not allowed on this server: ${tools.join(", ")}`;
    }
  }
  return { unavailable: { ...unavailable, ...extra } };
}

export type AgentEffectiveToolEntry = {
  name: string;
  capability: AgentCapabilityId | "runtime" | "sandbox" | "product";
  source: "first_party" | "runtime" | "hosted" | "sandbox" | "mcp";
  visibility?: "upfront" | "search";
};

export type AgentEffectiveMcpServerEntry = {
  id: string;
  capability: AgentCapabilityId | "runtime" | "product";
  toolsKnown: boolean;
};

export const AgentEffectiveTools = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      capabilities: ResolvedAgentCapabilities,
      unavailable: z.array(AgentCapabilityId),
      /** False means media adapters await exact turn/credential attachment; tools does not guess them. */
      mediaToolsKnown: primitives.optionalBoolean,
      tools: z
        .array(
          z
            .object({
              name: z.string().min(1).max(512),
              capability: z.union([
                AgentCapabilityId,
                z.literal("runtime"),
                z.literal("sandbox"),
                z.literal("product"),
              ]),
              source: z.enum(["first_party", "runtime", "hosted", "sandbox", "mcp"]),
              visibility: z.enum(["upfront", "search"]).optional(),
            })
            .strict(),
        )
        .max(512),
      mcpServers: z
        .array(
          z
            .object({
              id: z.string().min(1).max(200),
              capability: z.union([AgentCapabilityId, z.literal("runtime"), z.literal("product")]),
              toolsKnown: primitives.boolean,
            })
            .strict(),
        )
        .max(256),
    })
    .strict(),
);
export type AgentEffectiveTools = z.infer<typeof AgentEffectiveTools>;

/**
 * Project known model tools through the same turn-time gates. External MCP
 * schemas are never guessed: their server stays toolsKnown:false until listed.
 */
export function projectAgentEffectiveTools(input: {
  config: ResolvedAgentConfig;
  firstPartyMcpTools: readonly FirstPartyMcpToolName[];
  mcpServerIds: readonly string[];
  /** Servers attached to the session itself; other non-built-in ids are workspace connectors. */
  productServerIds: ReadonlySet<string>;
  environment?: AgentToolEnvironment;
  runtimeToolNames?: readonly AgentFunctionToolName[];
  hostedToolNames?: readonly AgentFunctionToolName[];
  sandboxToolNames?: readonly AgentFunctionToolName[];
  routerToolNames?: readonly AgentFunctionToolName[];
  /** Raw first-party names; other entries use model-facing names. */
  upfrontToolNames?: ReadonlySet<string>;
  firstPartyModelNames?: ReadonlyMap<FirstPartyMcpToolName, string>;
  /** Native tools are attached only after selection and control-authority checks. */
  nativeComputerTools?: boolean;
  mediaAttachment?: AgentMediaAttachment | undefined;
}): AgentEffectiveTools {
  const { capabilities } = input.config;
  const media = resolveAgentMediaToolSurface(input.config, input.mediaAttachment);
  const mediaNames = new Set<string>([...media.hosted, ...media.runtime]);
  const families = resolveAgentToolFamilies(input.config, {
    ...input.environment,
    media: media.toolsKnown ? mediaNames.size > 0 : undefined,
    productServerIds: input.productServerIds,
  });
  const tools: AgentEffectiveToolEntry[] = input.firstPartyMcpTools
    .filter(families.allowsFirstPartyTool)
    .map((tool) => ({
      name: input.firstPartyModelNames?.get(tool) ?? `opengeni__${tool}`,
      capability: FIRST_PARTY_MCP_TOOL_CAPABILITIES[tool],
      source: "first_party",
      visibility: input.upfrontToolNames?.has(tool) ? "upfront" : "search",
    }));
  if (input.nativeComputerTools) {
    for (const tool of CUA_DESKTOP_TOOLS) {
      const name = `interaction__cua_${tool.name}`;
      if (!families.allowsFunctionTool(name)) continue;
      tools.push({
        name,
        capability: "browser",
        source: "first_party",
        visibility: input.upfrontToolNames?.has(name) ? "upfront" : "search",
      });
    }
  }
  const functionTool = (name: AgentFunctionToolName, source: AgentEffectiveToolEntry["source"]) => {
    const owner = AGENT_FUNCTION_TOOL_CAPABILITIES[name];
    if (owner === "media" && !mediaNames.has(name)) return;
    if (!families.allowsFunctionTool(name)) return;
    if (tools.some((tool) => tool.name === name)) return;
    tools.push({
      name,
      capability: owner,
      source,
      visibility:
        input.upfrontToolNames?.has(name) || source === "sandbox" || source === "hosted"
          ? "upfront"
          : "search",
    });
  };
  for (const name of input.hostedToolNames ?? []) functionTool(name, "hosted");
  for (const name of input.runtimeToolNames ?? []) functionTool(name, "runtime");
  for (const name of media.hosted) functionTool(name, "hosted");
  for (const name of media.runtime) functionTool(name, "runtime");
  for (const name of input.sandboxToolNames ?? []) functionTool(name, "sandbox");
  if (families.router)
    for (const name of input.routerToolNames ?? []) functionTool(name, "runtime");
  const builtin = AGENT_BUILTIN_MCP_SERVER_CAPABILITIES as Record<string, AgentToolCapability>;
  const mcpServers: AgentEffectiveMcpServerEntry[] = [...new Set(input.mcpServerIds)]
    .filter(families.allowsMcpServer)
    .sort()
    .map((id) => ({
      id,
      capability:
        builtin[id] ?? (input.productServerIds.has(id) ? "product" : "workspaceConnectors"),
      toolsKnown: id === "opengeni",
    }));
  return {
    capabilities: {
      ...capabilities,
      webSearch: families.webSearch,
      humanInput: families.humanInput,
      notifications: families.notifications,
      media: families.media,
    },
    mediaToolsKnown: media.toolsKnown,
    unavailable: [
      ...new Set([
        ...input.config.unavailable,
        ...AGENT_CAPABILITY_IDS.filter(
          (id) =>
            agentCapabilityEnabled(capabilities, id) &&
            (input.environment?.unavailable?.includes(id) ||
              (id === "webSearch" && !families.webSearch) ||
              (id === "humanInput" && !families.humanInput) ||
              (id === "notifications" && !families.notifications) ||
              (id === "media" && !families.media)),
        ),
      ]),
    ],
    tools,
    mcpServers,
  };
}
