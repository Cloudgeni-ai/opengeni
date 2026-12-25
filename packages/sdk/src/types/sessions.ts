import type { SessionAutomationWaitSummary, SessionAvatar } from "@opengeni/contracts";
import type { SessionActivity } from "@opengeni/contracts/session-activity";
import type { SessionListCounts } from "@opengeni/contracts/session-list-counts";
import type { SessionUsageLimit } from "@opengeni/contracts/session-usage-limits";
import type {
  AgentConfigRequest,
  AgentEffectiveTools,
  OrgAgentOverridesMode,
  OrgAgentRef,
  OrgAgentSessionRequest,
  ResolvedAgentConfig,
  SessionOrgAgent,
  SessionRemovedRepository,
} from "./agents";
import type { SessionBackgroundCommandActivity } from "./background-commands";
import type { McpConnectionAccountSelection } from "./connections";
import type { FirstPartyMcpToolName } from "./first-party-tools";
import type { GoalSpec, SessionGoalStatus } from "./goals";
import type { LatencyMode, ReasoningEffort } from "./models";
import type { PersonalResourceAttachmentIntent, ResourceRef } from "./resources";
import type { SandboxBackend, SandboxOs } from "./sandbox-capabilities";
import type { EffectiveSessionControl } from "./session-control";
import type { SessionWaitingOn } from "./session-links";
import type { SessionTenancyPublicProjection, SessionVisibility } from "./session-sharing";
import type {
  SessionEffectiveToolPolicy,
  SessionMcpApprovalPolicy,
  SessionMcpServerInput,
  SessionMcpServerMetadata,
  SessionToolPolicy,
  ToolRef,
} from "./session-tools";
import type { SessionTurnStatus, TurnInitiator } from "./session-turns";
import type { BundledSkillId, SessionSkill, SessionSkillInput } from "./skills";

export type SessionStatus =
  | "queued"
  | "running"
  | "idle"
  | "requires_action"
  | "recovering"
  | "waiting_capacity"
  | "failed"
  | "cancelled";

/** Full configuration, requested explicitly with sessions:control permission. */
export type SessionConfiguration = Session;

/** Chat rendering projection. Older servers may still include configuration. */
export type ChatSession = Omit<Session, "instructions" | "skills" | "effectiveTools"> &
  Partial<Pick<Session, "instructions" | "skills" | "effectiveTools">>;

export type SessionResponseMode = "full" | "chat";

/** Why the runtime refused to start a session's next turn. */
export type SessionAdmissionBlock = {
  reason:
    | "database_claim_rejected"
    | "initiator_membership_required"
    | "personal_resource_grant_required";
  sqlState: string | null;
  retryPolicy: "explicit_recheck";
  blockedAt: string;
};

export type Session = {
  /** Detail-only dispatch evidence; delivery does not prove turn execution. */
  dispatchWait?:
    | {
        state: "pending" | "acknowledged" | "unavailable";
        attempts: number;
        nextAttemptAt: string | null;
        lastError: string | null;
      }
    | null
    | undefined;
  /** Detail-only failure evidence through lastSequence; independent of timeline paging. */
  failureDiagnostics?:
    | {
        eventId: string;
        sequence: number;
        turnId: string | null;
        occurredAt: string;
        payload: unknown;
      }
    | null
    | undefined;
  bundledSkillIds?: BundledSkillId[] | undefined;
  id: string;
  workspaceId: string;
  accountId: string;
  status: SessionStatus;
  backgroundCommandActivity?: SessionBackgroundCommandActivity | undefined;
  hasSchedules?: boolean | undefined;
  /** An active schedule targeting this session can still start a run. */
  hasUpcomingSchedules?: boolean | undefined;
  /** An active automation targeting this session will run when one of its events arrives. */
  waitingForEvents?: boolean | undefined;
  /**
   * What the automations the reader can see are waiting for before they
   * continue this session: the next scheduled run and the first event. Null
   * when none of them can start a run.
   */
  automationWait?: SessionAutomationWaitSummary | null | undefined;
  initialMessage: string;
  title: string | null;
  titleSource: "user" | "agent" | null;
  /** Display-only one-line description of what this chat is for. Never sent to the model. */
  description?: string | null | undefined;
  /** Display-only avatar. Never sent to the model. */
  avatar?: SessionAvatar | null | undefined;
  /**
   * The agent this chat was started with; null for an ordinary chat. Fixed at
   * create. Omitted by older servers.
   */
  agentId?: string | null | undefined;
  /**
   * The organization agent (Console agents) this chat runs: key, version and
   * what this chat changed. Null or omitted for every other chat.
   */
  orgAgent?: SessionOrgAgent | null | undefined;
  instructions: string | null;
  /** Immutable normalized prompt-policy role; distinct from membership roles. */
  policyRole: string | null;
  resources: ResourceRef[];
  /**
   * Repositories a person removed from this chat, newest per repository. The
   * agent can't attach one again; a person attaching it again ends its record.
   */
  removedRepositories?: SessionRemovedRepository[] | undefined;
  skills: SessionSkill[];
  tools: ToolRef[];
  toolPolicy: SessionToolPolicy;
  toolPolicyVersion: number;
  effectiveToolPolicy?: SessionEffectiveToolPolicy | undefined;
  metadata: Record<string, unknown>;
  /** Present only when session-tenancy product activation is enabled for the organization. */
  tenancy?: SessionTenancyPublicProjection | undefined;
  /** Frozen creator fact; later turns carry their own independent initiator. */
  createdBy: TurnInitiator;
  createdByContext: Record<string, unknown>;
  model: string;
  reasoningEffort: ReasoningEffort;
  latencyMode: LatencyMode;
  sandboxBackend: SandboxBackend;
  sandboxOs: SandboxOs;
  sandboxGroupId: string;
  activeSandboxId: string | null;
  activeEpoch: number;
  /** Explicit connected-machine project root; null uses the agent launch root. */
  workingDir: string | null;
  // The rig + frozen rig version this session rides (M3). Both null for a
  // rig-less session. Frozen at create; a later rig promote never moves them.
  rigId: string | null;
  rigVersionId: string | null;
  /** Workspace channel the session is filed under; null = unfiled (inbox). */
  channelId: string | null;
  firstPartyMcpPermissions: string[] | null;
  firstPartyMcpTools: FirstPartyMcpToolName[];
  /**
   * Frozen agent configuration; null for sessions created without one (legacy
   * behavior). Omitted by older servers.
   */
  agent?: ResolvedAgentConfig | null | undefined;
  /** Capability-level catalog; absent on compact chat responses, null for legacy. */
  effectiveTools?: AgentEffectiveTools | null | undefined;
  mcpServers: SessionMcpServerMetadata[];
  mcpApprovalPolicies?: Record<string, SessionMcpApprovalPolicy> | undefined;
  parentSessionId: string | null;
  /** Immutable server-authored nested-agent lineage and policy snapshot. */
  rootSessionId: string;
  /**
   * The task root's usage limit and recorded API-equivalent model usage, on
   * detail reads and create responses. Omitted by older servers and list
   * reads: omission never means "no limit".
   */
  usageLimit?: SessionUsageLimit | undefined;
  nestedAgentDepth: number;
  maxNestedAgentDepthOverride: number | null;
  effectiveMaxNestedAgentDepth: number;
  nestedAgentDepthPolicySource: "session" | "workspace" | "deployment" | "default";
  nestedAgentDepthPolicySessionId: string | null;
  createIdempotencyKey: string | null;
  temporalWorkflowId: string | null;
  activeTurnId: string | null;
  queueVersion: number;
  queueHeadPosition: number;
  queueTailPosition: number;
  effectiveControl: EffectiveSessionControl;
  /** Current durable input wait; an elapsed deadline does not prove a new turn started. */
  inputWait?: { deadlineAt: string; reason: string } | null | undefined;
  /** Who the chat waits on: the agent said so, or an open question or approval. */
  waitingOn?: SessionWaitingOn | null | undefined;
  lastSequence: number;
  /** Multi-account Codex (P1): the account this session is pinned to (null ⇒ follow workspace active). */
  codexPinnedCredentialId?: string | null;
  /** Multi-account Codex (P1): the account the most recent turn ran on (the "Running on:" indicator). */
  codexLastCredentialId?: string | null;
  /** Accepted current-turn account, separate from future session preferences. */
  codexCurrentSelection?: { credentialId: string | null; waiting: boolean } | null | undefined;
  /**
   * Frozen at create. `remote_v2` ⇒ Codex remote compaction + Codex-only model
   * admission; `portable` ⇒ plaintext compaction and free provider switching.
   */
  codexCompactionMode: "remote_v2" | "portable";
  /**
   * The `code_search` decision frozen at create. A turn gets the tool only when
   * this is true, the deployment still offers it, the workspace is not Off, and
   * the turn has POSIX compute.
   */
  codeSearchEnabled?: boolean;
  /** Personal (authenticated subject) workspace pin state, never workspace-global. */
  pinned?: boolean;
  /** Stable pin ordering key; null when this subject has not pinned the session. */
  pinnedAt?: string | null;
  /** Optimistic pin-state revision; zero represents an absent pin relation. */
  pinVersion?: number;
  /** Personal explicit acknowledgment state. */
  unread?: boolean;
  /**
   * True when this failed session's failure was consumed by its parent agent,
   * which owns the follow-up. Absent when false and on older servers.
   */
  failureHandled?: boolean | undefined;
  /**
   * True when this `requires_action` session waits only on questions it put
   * to the agent that started it, which still has them. Absent when false and
   * on older servers.
   */
  questionWithAgent?: boolean | undefined;
  /** Personal actively-working label. */
  activelyWorking?: boolean;
  /** Optimistic unread/actively-working revision. */
  attentionVersion?: number;
  /** Personal archive state. */
  archived?: boolean;
  archivedAt?: string | null;
  /**
   * Read-only imported timeline, independent of personal archive/restore state.
   * Never model-facing conversation history.
   */
  importedArchive?: { importId: string; importedAt: string; readOnly: true } | undefined;
  /**
   * Idle-session archive state and keep-live exemption, workspace-wide and
   * independent of the personal `archived` flag. Absent on older servers.
   */
  retention?: SessionRetention | undefined;
  /**
   * Whether the next turns run unattended: no person will see or answer a
   * question until the task ends. Absent on older servers (attended).
   */
  unattended?: boolean | undefined;
  /** Optimistic archive-state revision. */
  archiveVersion?: number;
  /** Server-authoritative descendant counts populated by session-list reads. */
  treeStats?:
    | {
        directChildren: number;
        totalDescendants: number;
        runningDescendants: number;
        queuedDescendants: number;
        waitingDescendants?: number | undefined;
        attentionDescendants: number;
        pausedDescendants: number;
        /** Paused descendants whose work is parked for Resume. Absent from older servers. */
        pausedWorkDescendants?: number | undefined;
        failedDescendants: number;
        unreadDescendants?: number | undefined;
        unreadFailedDescendants?: number | undefined;
        activelyWorkingDescendants?: number | undefined;
        /**
         * Earliest moment one of the counted `attentionDescendants` entered
         * `requires_action`; null when none is waiting, absent on older servers.
         */
        attentionSince?: string | null | undefined;
        /** Counts are lower bounds rather than exact totals when true. */
        truncated: boolean;
      }
    | undefined;
  /**
   * When this session's own open turn entered `requires_action`. Populated by
   * list and lineage reads for `requires_action` sessions; null otherwise.
   */
  requiresActionSince?: string | null | undefined;
  /**
   * Only on rows of a `scheduledRuns: "group"` page: this row stands for
   * `count` runs of its automation (itself included) that match the page and
   * the caller's access. `truncated` makes `count` a lower bound.
   */
  scheduledRuns?: { count: number; truncated?: true | undefined } | undefined;
  /**
   * When the agent started waiting on a still-open connection card (connect,
   * reconnect or more access) in this chat; null or absent when none is open.
   * While the session is idle it needs the person, as an approval does.
   */
  awaitingConnectionSince?: string | null | undefined;
  /**
   * Set while the runtime refuses to start this session's next turn (status
   * `requires_action`, but nothing is asked of a person). Accepted work is
   * kept; Resume or a new Send/Steer rechecks admission. Absent on older servers.
   */
  admissionBlock?: SessionAdmissionBlock | null | undefined;
  /** Agent access scope; absent on servers before the agent-access release. */
  agentAccess?: SessionAgentAccess | undefined;
  /** Opaque end-user label; null when the session carries none. */
  scopeSubjectId?: SessionScopeSubjectId | null | undefined;
  /** Memory scope; absent on servers before the agent-access release. */
  memoryScope?: SessionMemoryScope | undefined;
  createdAt: string;
  updatedAt: string;
};

/** Additive receipt returned by POST /sessions. */
export type CreateSessionResponse<S extends ChatSession = Session> = S & {
  initialTurnId: string | null;
};

export type SessionSummary = Session;

/**
 * Compact list-only record, excluding prompts and execution configuration
 * other than the model and reasoning effort shown with a row.
 */
export type SessionListEntry = Pick<
  Session,
  | "id"
  | "workspaceId"
  | "accountId"
  | "status"
  | "activeTurnId"
  | "backgroundCommandActivity"
  | "hasSchedules"
  | "hasUpcomingSchedules"
  | "waitingForEvents"
  | "automationWait"
  | "title"
  | "titleSource"
  | "description"
  | "avatar"
  | "agentId"
  | "createdBy"
  | "channelId"
  | "parentSessionId"
  | "rootSessionId"
  | "effectiveControl"
  | "inputWait"
  | "waitingOn"
  | "lastSequence"
  | "pinned"
  | "pinnedAt"
  | "pinVersion"
  | "unread"
  | "failureHandled"
  | "questionWithAgent"
  | "activelyWorking"
  | "attentionVersion"
  | "archived"
  | "archivedAt"
  | "importedArchive"
  | "retention"
  | "archiveVersion"
  | "treeStats"
  | "requiresActionSince"
  | "scheduledRuns"
  | "awaitingConnectionSince"
  | "admissionBlock"
  | "createdAt"
  | "updatedAt"
> & {
  displayTitle: string;
  renameSeed: string;
  /**
   * The automation named in `metadata.scheduledTaskId`. On a
   * `scheduledRuns: "group"` page, set only for chats the scheduler started
   * for that automation (its runs); null for any other chat.
   */
  scheduledTaskId: string | null;
  siteOrigin: { siteId: string; title: string } | null;
  /**
   * Display-only: the latest started turn's model, or the session's stored
   * default when an explicit settings change is newer or no turn has started.
   * Rows the SDK projects from an older server's full pages carry the
   * session's effective model instead. `getSession` remains authoritative for
   * the composer default.
   */
  model?: string | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
  /**
   * Newest turn in execution order: the last queued turn, else the executing
   * turn, else the most recently finished one. Null when the session has no
   * turn; absent from older servers and SDK-projected full pages.
   */
  latestTurn?: SessionListLatestTurn | null | undefined;
  /**
   * What the chat is doing (`sessionActivity()` over this row's status,
   * effectiveControl and waits); a paused chat reads `paused` even while
   * a turn is held for Resume. Absent from older servers.
   */
  activity?: SessionActivity | undefined;
};

export type SessionListLatestTurn = {
  id: string;
  status: SessionTurnStatus;
  startedAt: string | null;
  finishedAt: string | null;
};

export type SessionListEntryResponse = Omit<SessionListResponse, "pinned" | "sessions"> & {
  projection: "summary";
  pinned: SessionListEntry[];
  sessions: SessionListEntry[];
};

/** The newest chats of one project, as its own list starts. */
export type SessionProjectChats = {
  channelId: string;
  sessions: SessionListEntry[];
  /**
   * Continues the project's own list after these chats: `listSessionSummaryPage`
   * with this `channelId`, `parentSessionId: null`, `scheduledRuns: "group"`
   * and `includePinned: false`. Null when it has no more.
   */
  nextCursor: string | null;
};

export type SessionProjectChatsResponse = {
  /** False: this server or caller has no such read; list each project instead. */
  available: boolean;
  projects: SessionProjectChats[];
};

/** Complete metadata for authorized roots and ordinary project trees. */
export type SessionListTotals = {
  needsYouCount: number;
  groups: Array<{
    channelId: string | null;
    total: number;
    /**
     * Active, unpinned top-level chats in the group: what its page
     * (`channelId`) lists of active chats with the same filters, except that
     * each automation run counts on its own and Site conversations count one
     * by one when `siteConversations` lists them. Archived chats never count,
     * whatever the page lists. `total` also counts sub-agent chats. Absent
     * from older servers.
     */
    chats?: number;
    /**
     * Only with `scheduledRuns: "group"`: the rows its page lists when it
     * folds runs, which is `chats` with each automation's runs counted once.
     * Absent otherwise, and from older servers.
     */
    foldedChats?: number;
    attention: number;
    attentionSince: string | null;
    failed: number;
    active: number;
    queued: number;
    unread: number;
    activeWork: number;
    /** Idle sessions parked on their own wake-up; already included in `active`. */
    waiting?: number;
  }>;
};

/**
 * One Site row in one project (`siteConversations: "group"`): a Site with
 * the viewer's conversations, created by a chat they list, or opened by them.
 * Counts are complete for the viewer, independent of page size.
 */
export type SiteConversationGroup = {
  siteId: string;
  channelId: string | null;
  /** The Site's current title when the viewer can read it, else its creation label. */
  title: string;
  /** Root conversations in the group; 0 for a Site with none yet. */
  conversations: number;
  /** When the Site last got a new published version (creation is the first); for a viewer who cannot read the Site, when its first conversation here started. Its conversations, the chats that made it and opening it never move it. */
  updatedAt: string;
  /** Creation time of the group's newest conversation, else of the Site. */
  createdAt: string;
  total: number;
  attention: number;
  attentionSince: string | null;
  failed: number;
  active: number;
  queued: number;
  waiting: number;
  unread: number;
  activeWork: number;
  /** This person pinned the Site in their sidebar. Absent when not pinned. */
  pinned?: true;
  pinnedAt?: string | null;
  /** The app's icon. Absent when it has none, or the viewer cannot read the app. */
  avatar?: SessionAvatar;
};

export type SessionListResponse<S extends ChatSession = Session> = {
  totals?: SessionListTotals;
  /** Instead of `totals`, when the request asked for `counts` and the server knows them. */
  counts?: SessionListCounts;
  needsYouOnly?: true;
  /** Receipt for the read-only (archived idle session) filter. */
  contentArchivedOnly?: true;
  /** Receipt for the started-or-messaged-by-you filter. */
  mineOnly?: true;
  /** Receipt for the `sessionIds` selection; older servers ignore that filter. */
  sessionIdsApplied?: true;
  pinned: S[];
  /** True when the server omitted older pins from its bounded pinned section. */
  pinnedTruncated?: boolean;
  /** Present only when the server recognized and applied additive list filters. */
  filtersApplied?: true;
  /** Effective server ordering. Name: ASCII-space trim, ASCII case fold,
   * UTF-8 byte order, id ASC. Date keys and id ties are DESC. */
  sortBy?: "updatedAt" | "createdAt" | "name" | "archivedAt";
  archiveStatus?: "active" | "archived" | "all";
  /** Server-resolved Site origin filter, when requested. */
  originSiteId?: string;
  /** Server-resolved Site access filter, when requested. */
  siteAccessId?: string;
  /** Receipt for the requested Site conversation mode. */
  siteConversations?: "include" | "group";
  /** Complete Site rows for a `group` root page, newest activity first. */
  siteGroups?: SiteConversationGroup[];
  /** True when Site rows beyond the server bound were omitted. */
  siteGroupsTruncated?: true;
  /**
   * Receipt for `scheduledRuns: "group"`: runs of one automation are one row
   * and the cursor pages by rows. Absent from older servers, which list every run.
   */
  scheduledRuns?: "group";
  /** Receipt for the `scheduledTaskId` filter; absent from older servers. */
  scheduledTaskId?: string;
  sessions: S[];
  nextCursor: string | null;
};

export type WorkClaimSubjectType =
  | "repository"
  | "branch"
  | "pull_request"
  | "issue"
  | "artifact"
  | "release"
  | "ci_run"
  | "other";

export type WorkClaimDiscoverySummary = {
  id: string;
  sessionId: string;
  subject: {
    namespace: string;
    type: WorkClaimSubjectType;
    canonicalKey: string;
    displayLabel: string | null;
  };
  role: "working" | "reviewing" | "monitoring" | "delivering";
  state: "active" | "released" | "superseded" | "stale";
  revision: number;
  provenance:
    | "explicit_agent"
    | "user_api"
    | "trusted_integration"
    | "session_resource"
    | "system_lifecycle";
  version: {
    kind:
      | "git_commit"
      | "branch_head"
      | "pull_request_head"
      | "artifact_version"
      | "release_version"
      | "ci_run"
      | "other";
    value: string;
  } | null;
  observedAt: string;
  updatedAt: string;
  settledAt: string | null;
};

export type WorkDiscoveryProjection = {
  claims: WorkClaimDiscoverySummary[];
  claimsTruncated: boolean;
  match: {
    class: "exact_subject" | "title" | "goal" | "fuzzy";
    field: "subject" | "title" | "goal" | "claim_key" | "claim_label";
    scoreBand: "exact" | "strong" | "related";
    claimId: string | null;
  } | null;
  possibleOverlap: boolean;
  advisoryOnly: true;
  noAdditionalAccess: true;
};

/** Compact, bounded session projection for workspace agent-topology browsers. */
export type AgentTopologySession = {
  id: string;
  title: string | null;
  titleTruncated: boolean;
  parentSessionId: string | null;
  rootSessionId: string;
  nestedAgentDepth: number;
  ancestorPath: Array<{
    id: string;
    title: string | null;
    titleTruncated: boolean;
  }>;
  status: SessionStatus;
  goal: {
    status: SessionGoalStatus;
    summary: string;
    summaryTruncated: boolean;
  } | null;
  pause: {
    state: "active" | "paused";
    additionalBlockerCount: number;
    source: {
      kind: "session" | "workspace";
      sessionId?: string | undefined;
      displayName: string;
      displayNameTruncated: boolean;
    } | null;
  };
  children: {
    directChildren: number;
    totalDescendants: number;
    runningDescendants: number;
    queuedDescendants: number;
    attentionDescendants: number;
    pausedDescendants: number;
    failedDescendants: number;
    truncated: boolean;
  };
  relatedWork: WorkDiscoveryProjection;
  createdAt: string;
  updatedAt: string;
};

export type AgentTopologyPageResponse = {
  sessions: AgentTopologySession[];
  total: number;
  hasMore: boolean;
  /** Operator rollout decision for human advisory presentation. */
  humanAdvisoriesEnabled?: boolean | undefined;
  nextCursor: string | null;
};

export type UpdateSessionPinRequest = {
  pinned: boolean;
  expectedVersion?: number;
};

export type UpdateSessionAttentionRequest = {
  unread?: boolean;
  acknowledgedThroughSequence?: number;
  activelyWorking?: boolean;
  expectedVersion?: number;
};

/**
 * Idle-session archive state. `archive` is null while the session is live; an
 * archived session keeps its readable timeline but is read-only.
 */
export type SessionRetention = {
  /** Never archive this session, however long it stays idle. */
  keepLive: boolean;
  archive: {
    state: "archiving" | "archived";
    archivedAt: string | null;
    /** Someone restored the chat; its stored content is being put back. */
    restoring?: true | undefined;
  } | null;
};

export type UpdateSessionRetentionRequest = {
  keepLive: boolean;
};

/** Turn a chat's unattended mode on or off from its next turn. */
export type UpdateSessionUnattendedRequest = {
  unattended: boolean;
};

/**
 * `archived: true` archives a root chat and its sub-chats; it is refused
 * (409 `session_archive_blocked`, blockers of kind `active_sub_chat`) while a
 * sub-chat is still in use, unless each is listed in `confirmActiveSubChats`,
 * and (blockers of kind `keep_live`) while a chat is kept live, unless each is
 * listed in `confirmKeepLive`.
 * `archived: false` brings the chat back at any time: exactly as it was within
 * the undo window, and later with stored content restored in the background.
 */
export type UpdateSessionArchiveRequest = {
  archived: boolean;
  /** Ids of sub-chats still in use to archive (and stop) too. */
  confirmActiveSubChats?: string[];
  /** Only when a person asked to archive these kept chats: their ids. The mark stays. */
  confirmKeepLive?: string[];
  /** Ignored; kept for older clients. */
  clientEventId?: string;
  /** Ignored; there is one kind of archive. Kept for older clients. */
  mode?: "pause_and_archive" | "hide_for_me";
  /** Ignored; archiving stops running work itself. Kept for older clients. */
  confirmPause?: boolean;
  /** Ignored; kept for older clients. */
  expectedVersion?: number;
};

export type LineageNode<S extends ChatSession = Session> = {
  session: S;
  children: LineageNode<S>[];
};

export type SessionLineageResponse<S extends ChatSession = Session> = {
  sessionHasSchedules?: boolean | undefined;
  sessionHasUpcomingSchedules?: boolean | undefined;
  sessionWaitingForEvents?: boolean | undefined;
  /** What the automations continuing the requested session are waiting for. */
  sessionAutomationWait?: SessionAutomationWaitSummary | null | undefined;
  ancestors: S[];
  children: LineageNode<S>[];
  truncated: boolean;
};

export type ChatCreateSessionResponse = CreateSessionResponse<ChatSession>;

export type ChatSessionListResponse = SessionListResponse<ChatSession>;

export type ChatSessionLineageResponse = SessionLineageResponse<ChatSession>;

export type ChatLineageNode = LineageNode<ChatSession>;

export type CreateSessionRequest = {
  /** Omitted: defaults/inheritance; []: no bundled guidance. Children cannot widen. */
  bundledSkillIds?: BundledSkillId[] | undefined;
  excludedMcpServerIds?: string[] | undefined;
  // Optional UUID preallocated by an embedding host so it can durably link its
  // projection before Opengeni admits the initial turn. Replays must retain the
  // same UUID and idempotency key.
  requestedSessionId?: string | undefined;
  /**
   * Optional usage limit for a new root task in USD micros of API-equivalent
   * model usage (null/omitted: no limit; 0: stop before the first model
   * request). Person or trusted host only. `OpenGeniClient.createSession`
   * sends a limited create with `startMode: "standard"`, which servers that
   * predate usage limits reject before creating or starting anything; it then
   * throws `OpenGeniSessionUsageLimitUnsupportedError`, as it does for a
   * response that does not echo the requested limit.
   */
  usageLimitMicros?: number | null | undefined;
  visibility?: SessionVisibility | undefined;
  initialMessage?: string | undefined;
  /** Exempt the new session from the idle-session archive, e.g. for a persistent agent. */
  keepLive?: boolean | undefined;
  /**
   * No person will see or answer questions until the task ends (an API
   * automation or other headless run). The agent is told so and resolves open
   * choices itself instead of asking; tools that wait for a person are not
   * offered, and a call that needs someone's approval is refused instead of
   * waiting. A person's later message does not change it; turn it off with
   * `updateSessionUnattended`. Not inherited by child sessions, and a fork
   * reads as attended. Servers that predate it ignore it.
   */
  unattended?: boolean | undefined;
  /**
   * Start the chat with an agent the caller can use: it follows the agent's
   * current Instructions. Its First message is not sent; the app puts it in
   * the composer instead.
   */
  agentId?: string | undefined;
  /**
   * The new chat's name, description and avatar, as if a person set them (a
   * bot started from a template, for example). Display metadata only; never
   * sent to the model.
   */
  profile?:
    | {
        title?: string | undefined;
        description?: string | undefined;
        avatar?: SessionAvatar | undefined;
      }
    | undefined;
  /**
   * `realtime` creates an idle session shell so realtime voice can be the
   * first interaction. `standard` is the explicit default; `createSession`
   * sends it with a usage limit so servers that predate limits reject the
   * create instead of starting uncapped work.
   */
  startMode?: "realtime" | "standard" | undefined;
  /** Model-visible application context attached to the initial user message; omitted by standard timeline rendering. */
  modelContext?: string | undefined;
  /**
   * Tools `modelContext` is for, such as the tool that reaches the open
   * document it names, or the tools an application's MCP server publishes for
   * the record it names (by their published names). The first turn loads them
   * before its first model request, as a tool search by name would, so it can
   * use them without searching; the session's tools are unchanged. Decided
   * once at creation; names outside the session's tool selection are ignored.
   */
  modelContextTools?: string[] | undefined;
  /**
   * IANA time zone of the person sending `initialMessage` (for example
   * `Europe/Oslo`), so the model sees the message's local time. In a browser
   * or app the client fills in the device's zone when this is omitted;
   * invalid names are dropped.
   */
  timeZone?: string | undefined;
  // Per-session agent persona/system instructions (org-visible metadata, not a
  // secret). Delivered system-level, composed AFTER the per-workspace persona —
  // how a host supplies per-agent-type prompts without leaking them into the
  // user-visible timeline. Trimmed, non-empty, max 65536 chars.
  instructions?: string | undefined;
  /** Immutable normalized prompt-policy role; distinct from membership roles. */
  policyRole?: string | undefined;
  resources?: ResourceRef[] | undefined;
  /** Inline skills fixed onto this session; omitted children inherit them. */
  skills?: SessionSkillInput[] | undefined;
  /** Installed session-selected Skill identities to freeze onto this session at creation. */
  installedSkillIds?: string[] | undefined;
  /**
   * MCP servers to select. Omitted follows the workspace defaults; an explicit
   * array (including `[]`) is an exact allow-list over workspace/deployment
   * servers. Servers attached in this request's `mcpServers` are always
   * selected; list one here only to set `eager`/`optional`.
   */
  tools?: ToolRef[] | undefined;
  metadata?: Record<string, unknown> | undefined;
  model?: string | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
  latencyMode?: LatencyMode | undefined;
  sandboxBackend?: SandboxBackend | undefined;
  // The enrolled machine (a sandbox id) to run this session on; seeds the
  // active-sandbox pointer at creation so the first turn lands on it.
  targetSandboxId?: string | undefined;
  // Host working directory for a connected-machine target (the agent runs here;
  // default = the machine's launch dir). Ignored for managed sandboxes.
  workingDir?: string | undefined;
  // The rig to bind this session to (M3). Its active version is frozen onto the
  // session at create. Omitted ⇒ the workspace default rig when set, else rig-less.
  rigId?: string | undefined;
  /**
   * The session goal. When omitted on a top-level `unattended: true` create
   * with an `initialMessage`, Opengeni sets a goal that stands for that
   * message, so the run keeps going until the agent completes or pauses it.
   * `null` creates the session without a goal.
   */
  goal?: GoalSpec | null | undefined;
  clientEventId?: string | undefined;
  // Workspace-scoped CREATE idempotency key: forward a STABLE value to make a
  // double-submit/retry of the same logical create collapse to one session.
  // Distinct from the per-call clientEventId.
  idempotencyKey?: string | undefined;
  // The caller's new-chat draft revision this create was composed from. The
  // create is never refused over it: once the session is accepted, the server
  // clears that draft only while it is still at this revision or holds exactly
  // what was sent, so a newer draft saved on another device stays.
  expectedNewSessionDraftRevision?: number | undefined;
  agentLearning?: import("@opengeni/contracts").AgentLearningOverrides | undefined;
  maxNestedAgentDepth?: number | undefined;
  firstPartyMcpPermissions?: string[] | undefined;
  firstPartyMcpTools?: FirstPartyMcpToolName[] | undefined;
  /**
   * One agent configuration: capabilities, identity, instructions alias and
   * renderer. Omission keeps today's behavior (a child inherits its parent's).
   * Children may only narrow. Requires the server's admission switch.
   *
   * Or an organization agent (Console agents): its key or id, or
   * `{ ref, ...changes }`, where the other fields change settings for this
   * chat only and `instructions` are added after the agent's. `agentId` keeps
   * naming workspace agents only.
   */
  agent?: AgentConfigRequest | OrgAgentRef | OrgAgentSessionRequest | undefined;
  /**
   * `reject`: refuse the create (422 `agent_override_rejected`) when it would
   * change the organization agent's settings. Default `allow`.
   */
  agentOverrides?: OrgAgentOverridesMode | undefined;
  mcpServers?: SessionMcpServerInput[] | undefined;
  mcpApprovalPolicies?: Record<string, SessionMcpApprovalPolicy> | undefined;
  connectionAccounts?: McpConnectionAccountSelection[] | undefined;
  /** Atomically attach the server-derived personal rig closure to the initial turn. */
  personalResourceAttachment?: PersonalResourceAttachmentIntent | undefined;
  // Shared-sandbox placement (mirror of `@opengeni/contracts` CreateSessionRequest.sandbox,
  // addendum 05 §D.1). Three-way union; OMITTED ⇒ the context-dependent server default
  // (from inside a session → "shared" with the creator's box, top-level → "new").
  //   - "shared":  join the CREATOR's box (requires a parent session; top-level → 422).
  //   - "new":     mint a fresh singleton box (group ≡ the new session's id).
  //   - {groupId}: join a SPECIFIC sibling group in THIS workspace (manager fan-out).
  sandbox?: "shared" | "new" | { groupId: string } | undefined;
  // --- Agent access scope, end-user label, memory scope ---------------------
  // Mirror of the contracts additions that land with the session agent-access
  // release. Which other sessions the agent may reach; defaults to "workspace"
  // on the platform (the chat facade defaults to "session").
  agentAccess?: SessionAgentAccess | undefined;
  /** Opaque end-user label inside the workspace. Not a subject, not authority. */
  /** Select identity with server-side asUser(), not session creation data. */
  scopeSubjectId?: never;
  /** Which Memory the agent reads and where it saves; "user" requires `scopeSubjectId`. */
  memoryScope?: SessionMemoryScope | undefined;
};

export type SessionAgentAccess = "session" | "user" | "workspace";

export type SessionScopeSubjectId = string;

export type SessionMemoryScope = "workspace" | "user" | "off";

// --- Organization-wide session list (org API key or organization owner) -----------------------

export type ListOrganizationSessionsOptions = {
  /** Page size, 1..200; the server default is 50. */
  limit?: number | undefined;
  /** `nextCursor` from the previous page. */
  cursor?: string | undefined;
  /** Keep only sessions labelled with this exact end user. */
  scopeSubjectId?: string | undefined;
  /** Keep only sessions in this exact lifecycle state. */
  status?: SessionStatus | undefined;
  signal?: AbortSignal | undefined;
};

/**
 * One page of `GET /v1/organizations/:organizationId/sessions`. Rows come from
 * every shared workspace the caller may read, each carrying its
 * `workspaceId`; personal workspaces are never included and private sessions
 * stay invisible. A page may be shorter than `limit` while `nextCursor` is
 * still set, so follow `nextCursor` until it is null.
 */
export type OrganizationSessionListResponse = {
  sessions: Session[];
  nextCursor: string | null;
};

export type UpdateSessionRequest = {
  title?: string | undefined;
  /** Empty string clears the description. */
  description?: string | null | undefined;
  avatar?: SessionAvatar | null | undefined;
};

// --- Operator context controls (/clear, /compact) ----------------------------

/** Outcome of a manual /compact trigger. */
export type CompactSessionContextResult = {
  /** pending waits for the current safe boundary; completed ran while idle. */
  status: "pending" | "completed" | "noop";
  message: string;
};
