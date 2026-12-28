// What may be approved from a notification, which shows neither who an action
// reaches nor what it changes. A name says nothing certain about a tool nobody
// here knows, so both lists are exact: anything else is approved on its card.
// Add an entry only when it reaches nobody else, isn't public, spends nothing
// and removes nothing, whatever its arguments are. Pure: no imports.

/**
 * Tools known to reach nobody, by the server they run on: its address, or
 * "opengeni" for Opengeni's own. Another server may use the same name for
 * anything. `tool-review-reach` still reads each call's own people.
 */
const TOOLS: Readonly<Record<string, ReadonlySet<string>>> = {
  // Gmail: reading, drafts and labels. A move to Trash is told apart by `movesMailToTrash`.
  "https://gmailmcp.googleapis.com": new Set([
    "batch_modify_messages",
    "create_draft",
    "create_label",
    "download_attachment",
    "download_message",
    "get_draft",
    "get_label",
    "get_message",
    "get_profile",
    "get_thread",
    "label_message",
    "label_thread",
    "list_drafts",
    "list_labels",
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
  ]),
  // Outlook: reading, drafts and folders.
  "https://graph.microsoft.com": new Set([
    "me_createmailfolders",
    "me_createmessages",
    "me_listmailfolders",
    "me_listmessages",
    "me_messages_message_createreply",
  ]),
  // Resend: reading.
  "https://mcp.resend.com": new Set(["get-received-email", "list-received-emails"]),
  // Google Calendar: only an event read without guests.
  "https://calendarmcp.googleapis.com": new Set([
    "create_event",
    "find_free_busy",
    "get_event",
    "list_calendars",
    "list_events",
    "update_event",
  ]),
  // Google Drive: reading.
  "https://drivemcp.googleapis.com": new Set([
    "download_file_content",
    "get_file_metadata",
    "get_file_permissions",
    "list_recent_files",
    "read_file_content",
    "search_files",
  ]),
  // Slack: reading.
  "https://mcp.slack.com": new Set([
    "slack_download_file",
    "slack_get_channel_info",
    "slack_get_user_info",
    "slack_list_channel_members",
    "slack_list_channels",
    "slack_list_users",
    "slack_read_channel",
    "slack_read_thread",
  ]),
  // GitHub: reading.
  "https://api.github.com": new Set([
    "branches_list",
    "checks_summary",
    "code_search",
    "file_get",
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
  ]),
  // Issue trackers, error trackers and documentation: reading.
  "https://mcp.linear.app": new Set([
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
  ]),
  "https://mcp.sentry.dev": new Set([
    "find_organizations",
    "search_errors",
    "search_issues",
    "search_sentry_tools",
  ]),
  "https://mcp.deepwiki.com": new Set(["read_wiki_contents", "read_wiki_structure"]),
  "https://docs.opengeni.ai": new Set(["search_opengeni"]),
  // Opengeni's own: reading chats in another workspace, and giving a chat a
  // repository its person already has.
  opengeni: new Set([
    "github_repositories_list",
    "github_repository_attach",
    "session_events",
    "session_get",
    "session_wait",
    "sessions_list",
  ]),
};

/** Whether a tool is known to reach nobody, spend nothing and remove nothing. */
export function toolKnownToReachNobody(server: string | undefined, toolName: string): boolean {
  return server !== undefined && Object.hasOwn(TOOLS, server) && TOOLS[server]!.has(toolName);
}

/**
 * What an app action's request may hold: each field with any value (`true`),
 * with one of these (`undefined`: left out), or with fields of its own.
 */
type Allowed = { readonly [field: string]: true | readonly unknown[] | Allowed };

/** A new chat's goal may set limits, but not let the agent change it freely. */
const NEW_GOAL: Allowed = {
  text: true,
  successCriteria: true,
  rootConstraints: true,
  mutationPolicy: [undefined, "review_changes", "preserve_intent"],
};

/**
 * App actions that only arrange chats, by their catalog ID, with the whole
 * request each may send. Their question doesn't show the request, so a field
 * that isn't here opens the card: it may share, spend or give access.
 */
const APP_ACTIONS: Readonly<Record<string, Allowed>> = {
  // Shared with the workspace or not, a new chat holds only what starts it. It
  // gets no accounts, vaults, tools or repositories beyond the defaults.
  createSession: {
    agentAccess: true,
    channelId: true,
    clientEventId: true,
    goal: NEW_GOAL,
    idempotencyKey: true,
    initialMessage: true,
    instructions: true,
    latencyMode: true,
    memoryScope: true,
    model: true,
    profile: true,
    reasoningEffort: true,
    sandboxBackend: true,
    targetSandboxId: true,
    timeZone: true,
    visibility: true,
    workingDir: true,
  },
  // A copy holds the whole conversation, so sharing it opens the card.
  forkSession: {
    idempotencyKey: true,
    sourceEventId: true,
    visibility: ["private"],
    workspaceSharedAcknowledged: true,
  },
  pinSessionCodexAccount: { target: true },
  setSessionInboxMute: { repliesMuted: true, scope: true },
  setSessionModelAccount: { connectionId: true, provider: true },
  updateArtifactPin: { pinned: true },
  updateGoal: {
    changeKind: true,
    expectedObjectiveRevision: true,
    rationale: true,
    status: true,
    successCriteria: true,
    text: true,
  },
  updateSession: { avatar: true, description: true, title: true },
  updateSessionArchive: {
    archived: true,
    clientEventId: true,
    confirmActiveSubChats: true,
    confirmKeepLive: true,
    confirmPause: true,
    expectedVersion: true,
    mode: true,
  },
  updateSessionAttention: {
    acknowledgedThroughSequence: true,
    activelyWorking: true,
    expectedVersion: true,
    unread: true,
  },
  updateSessionChannel: { channelId: true },
  updateSessionPin: { expectedVersion: true, pinned: true },
  // Asking before a tool runs, or blocking it, gives nothing away. Letting it
  // run without asking answers every later question about it.
  updateConnectorToolPermissions: {
    connectionId: true,
    expectedRevision: true,
    instanceKey: true,
    permission: ["ask", "block"],
    target: true,
    toolNames: true,
  },
  // Reads how much of a subscription is left.
  refreshClaudeSubscriptionAccountUsage: {},
  refreshCodexUsage: {},
  refreshOrganizationClaudeSubscriptionAccountUsage: {},
  refreshOrganizationClaudeSubscriptionUsage: {},
  refreshWorkspaceClaudeSubscriptionUsage: {},
};

/** The app actions that may be approved unseen, when their request allows it. */
export const APP_ACTIONS_APPROVABLE_UNSEEN: readonly string[] = Object.keys(APP_ACTIONS);

/** Whether a change in the app is known to share, spend, remove and give away nothing. */
export function appActionKnownToBeHarmless(id: string, body: unknown): boolean {
  return Object.hasOwn(APP_ACTIONS, id) && holdsOnly(body ?? {}, APP_ACTIONS[id]!);
}

function holdsOnly(value: unknown, allowed: Allowed): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const sent = value as Record<string, unknown>;
  return (
    Object.keys(sent).every((field) => Object.hasOwn(allowed, field)) &&
    Object.entries(allowed).every(([field, rule]) => {
      if (rule === true) return true;
      if (Array.isArray(rule)) return rule.includes(sent[field]);
      return (sent[field] ?? null) === null || holdsOnly(sent[field], rule as Allowed);
    })
  );
}
