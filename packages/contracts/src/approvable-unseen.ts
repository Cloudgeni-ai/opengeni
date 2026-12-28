// What may be approved from a notification, which shows neither who an action
// reaches nor what it changes. A name says nothing certain about a tool nobody
// here knows, so both lists are exact: anything else is approved on its card.
// Add an entry only when it reaches nobody else, isn't public, spends nothing
// and removes nothing, whatever its arguments are. Pure: no imports.

/** Tools known to reach nobody. `tool-review-reach` still reads each call's own people. */
const TOOLS: ReadonlySet<string> = new Set([
  // Mail: reading, drafts and labels. A move to Trash is told apart by `movesMailToTrash`.
  "batch_modify_messages",
  "create_draft",
  "create_label",
  "download_attachment",
  "download_message",
  "get_attachment",
  "get_draft",
  "get_label",
  "get_message",
  "get_profile",
  "get_thread",
  "get-received-email",
  "label_message",
  "label_thread",
  "list_drafts",
  "list_labels",
  "list-received-emails",
  "me_createmailfolders",
  "me_createmessages",
  "me_listmailfolders",
  "me_listmessages",
  "me_messages_message_createreply",
  "modify_message",
  "modify_thread",
  "restore_message",
  "restore_thread",
  "search_messages",
  "search_threads",
  "unlabel_message",
  "unlabel_thread",
  "update_draft",
  "update_label",
  // Calendar: only an event read without guests.
  "create_event",
  "find_free_busy",
  "get_event",
  "list_calendars",
  "list_events",
  "update_event",
  // Files: reading.
  "download_file_content",
  "get_file_metadata",
  "get_file_permissions",
  "list_recent_files",
  "read_file_content",
  "search_files",
  // Chat services: reading.
  "list_chats",
  "read_chat",
  "slack_download_file",
  "slack_get_channel_info",
  "slack_get_user_info",
  "slack_list_channel_members",
  "slack_list_channels",
  "slack_list_users",
  "slack_read_channel",
  "slack_read_thread",
  // Code: reading, and giving a chat a repository its person already has.
  "branches_list",
  "checks_summary",
  "code_search",
  "file_get",
  "github_repositories_list",
  "github_repository_attach",
  "issue_get",
  "issues_list",
  "organizations_list",
  "owner_repositories_list",
  "pull_request_get",
  "pull_request_reviews_list",
  "pull_requests_list",
  "ref_get",
  "repositories_list",
  "repository_get",
  "workflow_job_logs_get",
  "workflow_run_get",
  "workflow_runs_list",
  // Issue trackers, error trackers and documentation: reading.
  "find_organizations",
  "get_issue",
  "get_project",
  "get_user",
  "list_comments",
  "list_issue_labels",
  "list_issue_statuses",
  "list_issues",
  "list_projects",
  "list_teams",
  "list_users",
  "read_wiki_contents",
  "read_wiki_structure",
  "search_errors",
  "search_issues",
  "search_sentry_tools",
  // The person's own chats in another workspace.
  "search_opengeni",
  "session_events",
  "session_get",
  "session_pause",
  "session_queue_message",
  "session_resume",
  "session_steer",
  "session_wait",
  "sessions_list",
]);

/** Whether a tool is known to reach nobody, spend nothing and remove nothing. */
export function toolKnownToReachNobody(toolName: string): boolean {
  return TOOLS.has(toolName);
}

/**
 * App actions that only arrange the person's own work, by their catalog ID.
 * Their question says what they do. Reads are allowed without being listed.
 */
export const APP_ACTIONS_APPROVABLE_UNSEEN: ReadonlySet<string> = new Set([
  // Chats.
  "createSession",
  "forkSession",
  "setSessionInboxMute",
  "swapActiveSandbox",
  "updateArtifactPin",
  "updateGoal",
  "updateSession",
  "updateSessionArchive",
  "updateSessionAttention",
  "updateSessionChannel",
  "updateSessionPin",
  // Workspaces.
  "createWorkspace",
  "setWorkspaceInferenceState",
  "setWorkspacePauseTimer",
  // Which of the person's subscriptions new work uses, and how much is left.
  "activateClaudeSubscriptionAccount",
  "activateCodexAccount",
  "activateOrganizationClaudeSubscriptionAccount",
  "activateOrganizationSuperGrokAccount",
  "activateSuperGrokAccount",
  "pinSessionCodexAccount",
  "refreshClaudeSubscriptionAccountUsage",
  "refreshCodexUsage",
  "refreshOrganizationClaudeSubscriptionAccountUsage",
  "refreshOrganizationClaudeSubscriptionUsage",
  "refreshWorkspaceClaudeSubscriptionUsage",
  "setAntigravityAccountAllocator",
  "setClaudeSubscriptionAccountAllocator",
  "setCodexAccountAllocator",
  "setOrganizationClaudeSubscriptionAccountAllocator",
  "setOrganizationSuperGrokAccountAllocator",
  "setSessionModelAccount",
  "setSuperGrokAccountAllocator",
  // Integrations. Signing in still takes the person; the question names the tools and their approval.
  "startConnectionOAuth",
  "updateConnectorToolPermissions",
]);
