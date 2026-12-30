import type {
  AppSyncPaging,
  AppSyncTableTarget,
  ScheduledTaskEvents,
  ScheduledTaskEventsInput,
  ScheduledTaskRunEventOccurrence,
  ScheduledTaskSkill,
} from "@opengeni/contracts";
import type { AgentConfigRequest, VaultPolicy } from "./agents";
import type { ConnectionKind, McpConnectionAccountSelection } from "./connections";
import type { FirstPartyMcpToolName } from "./first-party-tools";
import type { GoalSpec } from "./goals";
import type { ReasoningEffort } from "./models";
import type { KnownPermission, Permission } from "./permissions";
import type { ResourceRef } from "./resources";
import type { SandboxBackend } from "./sandbox-capabilities";
import type { SessionVisibility } from "./session-sharing";
import type { SessionMcpServerInput, ToolRef } from "./session-tools";
import type { TurnInitiator, TurnInitiatorContext } from "./session-turns";
import type { SessionAgentAccess, SessionMemoryScope } from "./sessions";
import type { BundledSkillId } from "./skills";

export type ScheduledTaskStatus = "active" | "paused";

export type ScheduledTaskRunMode = "new_session_per_run" | "reusable_session" | "existing_session";

/**
 * Whose authority a new schedule runs with: `creator` (the person who saves
 * it owns it, the default) or `workspace` (nobody owns it; its runs use only
 * workspace connections and secrets).
 */
export type ScheduledTaskRunAs = "creator" | "workspace";

export type ScheduledTaskOverlapPolicy = "allow_concurrent" | "skip" | "buffer_one" | "steer";

/**
 * What a run of an automation that interrupts its chat (`steersAnyTurn`) did
 * there. `interrupts`: it reaches the chat at its next model step whoever
 * started the turn. The others wait for a turn someone else started: the
 * automation may not steer the chat (`waits_no_access`), the chat runs on
 * someone else's personal machine (`waits_personal_machine`), or this chat
 * itself caused every event of the run (`waits_own_event`).
 */
export type ScheduledTaskRunSteerOutcome =
  | "interrupts"
  | "waits_no_access"
  | "waits_personal_machine"
  | "waits_own_event";

export type ScheduledTaskDayOfWeek =
  | "SUNDAY"
  | "MONDAY"
  | "TUESDAY"
  | "WEDNESDAY"
  | "THURSDAY"
  | "FRIDAY"
  | "SATURDAY";

export type ScheduledTaskScheduleSpec =
  | { type: "manual" }
  | { type: "once"; runAt: string; timeZone: string }
  | {
      type: "interval";
      everySeconds: number;
      startAt?: string | undefined;
      endAt?: string | undefined;
    }
  | {
      type: "calendar";
      timeZone: string;
      hour: number;
      minute: number;
      daysOfWeek?: ScheduledTaskDayOfWeek[] | undefined;
    };

export type IncidentTelemetrySeriesMetadata = {
  metric: string;
  labels: string[];
};

export type IncidentTelemetryDataRoute =
  | { kind: "mcp"; serverId: string }
  | { kind: "first_party"; tool: FirstPartyMcpToolName }
  | { kind: "vault"; vaultName: string; secretNames: string[] }
  | { kind: "rig_credential_hook"; credentialHookId: string };

export type IncidentTelemetryPreflight = {
  requiredResources: ResourceRef[];
  requiredMcpServerIds: string[];
  requiredFirstPartyMcpTools: FirstPartyMcpToolName[];
  requiredFirstPartyMcpPermissions: KnownPermission[];
  requiredRig: { name: string; credentialHookIds: string[] } | null;
  requiredVaultNames: string[];
  requiredSecretNames: string[];
  dataSource: {
    kind: "prometheus";
    queryPath: "/api/v1/query" | "/api/v1/query_range";
    workspaceLabel: string;
    alertSelectorLabels: string[];
    route: IncidentTelemetryDataRoute;
    requiredSeries: IncidentTelemetrySeriesMetadata[];
    availableSeries: IncidentTelemetrySeriesMetadata[];
  };
};

export type IncidentTelemetryPreflightInput = Omit<
  IncidentTelemetryPreflight,
  | "requiredResources"
  | "requiredMcpServerIds"
  | "requiredFirstPartyMcpTools"
  | "requiredFirstPartyMcpPermissions"
  | "requiredRig"
  | "requiredVaultNames"
  | "requiredSecretNames"
> & {
  requiredResources?: ResourceRef[] | undefined;
  requiredMcpServerIds?: string[] | undefined;
  requiredFirstPartyMcpTools?: FirstPartyMcpToolName[] | undefined;
  requiredFirstPartyMcpPermissions?: KnownPermission[] | undefined;
  requiredRig?: { name: string; credentialHookIds?: string[] | undefined } | null | undefined;
  requiredVaultNames?: string[] | undefined;
  requiredSecretNames?: string[] | undefined;
};

export type ScheduledTaskAgentConfig = {
  /**
   * The workspace agent each run's chat is with (an agent's "Starts when"):
   * its Instructions, Memory and Can use apply. Only for a task that starts
   * its own chats.
   */
  agentId?: string | undefined;
  /** Agent configuration for every generated session; omitted keeps legacy behavior. */
  agent?: AgentConfigRequest | undefined;
  /**
   * Connector accounts a person pinned for a schedule that starts its own
   * session. Each pinned pair narrows its connector; every other connector
   * uses the owner's current accounts at each run.
   */
  pinnedAccounts?: McpConnectionAccountSelection[] | undefined;
  /** Skip an occurrence instead of running without an unusable pinned account. */
  pinnedAccountsRequired?: true | undefined;
  /** @deprecated Integration Knowledge sync was removed; servers refuse this with 410. It goes in the next SDK major. */
  knowledgeSource?: Extract<ScheduledTaskAction, { kind: "knowledge_source_sync" }> | undefined;
  bundledSkillIds?: BundledSkillId[] | undefined;
  prompt: string;
  resources: ResourceRef[];
  tools: ToolRef[];
  /**
   * Present when runs follow the workspace's default connectors (minus the
   * excluded ones) plus `tools`; absent when runs get exactly `tools`.
   */
  toolPolicy?: ScheduledTaskToolPolicy | undefined;
  metadata: Record<string, unknown>;
  slackBotConnectionId?: string | undefined;
  /** Slack channel a person chose for this task's bot posts; requires slackBotConnectionId. */
  slackBotChannelId?: string | undefined;
  model?: string | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
  sandboxBackend?: SandboxBackend | undefined;
  /** Follow the workspace machine when creating each new run chat. */
  executionTarget?: "workspace_default" | undefined;
  machineTarget?: { targetSandboxId: string; workingDir?: string | undefined } | undefined;
  goal?: GoalSpec | undefined;
  executionClass?: "incident_telemetry" | undefined;
  incidentTelemetryPreflight?: IncidentTelemetryPreflight | undefined;
  maxNestedAgentDepth?: number | undefined;
  /** Seconds a run may wait on a person before the scheduler answers for it. */
  approvalTimeoutSeconds?: number | undefined;
  /** Whether the chats this task starts run unattended; see the request type. */
  unattended?: boolean | undefined;
  /** Remote MCP servers attached to each chat the task starts. */
  mcpServers?: ScheduledTaskMcpServer[] | undefined;
  /** Memory, agent reach and inline Skills of each chat the task starts. */
  memoryScope?: SessionMemoryScope | undefined;
  agentAccess?: SessionAgentAccess | undefined;
  skills?: ScheduledTaskSkill[] | undefined;
};

/** A session-create MCP server without static headers, for chats a task starts. */
export type ScheduledTaskMcpServer = Omit<SessionMcpServerInput, "headers">;

export type ScopedKnowledgeScope =
  | { kind: "organization"; workspaceId: null; subjectId: null }
  | { kind: "workspace"; workspaceId: string; subjectId: null }
  | { kind: "personal"; workspaceId: string | null; subjectId: string };

/** @deprecated Integration Knowledge sync was removed; current servers never return it. It goes in the next SDK major. */
export type KnowledgeSourceSyncLimits = {
  maxItems: number;
  maxBytes: number;
  maxFileBytes: number;
  maxProviderRequests: number;
  maxElapsedSeconds: number;
  maxConcurrency: number;
  maxFailureDetails: number;
};

export type ScheduledTaskAction =
  | { kind: "agent_turn" }
  | {
      kind: "knowledge_source_sync";
      sourceId: string;
      sourceGeneration: number;
      sourceLifecycleGeneration: number;
      sourceConfigGeneration: number;
      controlWorkspaceId: string;
      providerCoordinationKey: string;
      connection: {
        connectionId: string;
        connectionVersion: number;
        providerDomain: string;
        kind: ConnectionKind;
        ownerSubjectId: string;
      };
      destination: ScopedKnowledgeScope;
      initiatingSubjectId: string;
      allDescendants: boolean;
      limits: KnowledgeSourceSyncLimits;
    }
  | {
      /** An App data sync (see the App sync methods); no model runs. */
      kind: "app_sync";
      siteId: string;
      /** The collection it fills; for an SQL table (`target`), the table's name. */
      collection: string;
      mode: "shared" | "personal";
      ownerSubjectId: string;
      tool: { serverId: string; toolName: string };
      declaredTools: Array<{ serverId: string; toolName: string }>;
      connectorTool?: { serverId: string; toolName: string } | null | undefined;
      arguments: Record<string, unknown>;
      recordsPath: string | null;
      key: string;
      fields: string[] | null;
      target?: AppSyncTableTarget | null | undefined;
      paging?: AppSyncPaging | null | undefined;
      maxRecords?: number | null | undefined;
      removeMissing?: boolean | undefined;
      /** The account (route server id) the owner chose for a shared sync. */
      ownerAccount?: string | null | undefined;
    };

export type ScheduledTask = {
  id: string;
  accountId: string;
  workspaceId: string;
  name: string;
  /** Immutable execution owner; null for workspace/service tasks. */
  ownerSubjectId: string | null;
  /**
   * Who can see this schedule. `workspace`: everyone in the workspace.
   * `private`: only its owner; its runs create Only me chats owned by them.
   */
  visibility: SessionVisibility;
  status: ScheduledTaskStatus;
  schedule: ScheduledTaskScheduleSpec;
  temporalScheduleId: string;
  runMode: ScheduledTaskRunMode;
  overlapPolicy: ScheduledTaskOverlapPolicy;
  /**
   * Present and true when a run also takes over from a turn someone else
   * started. Counts only with `overlapPolicy: "steer"` in a chat it continues.
   */
  steersAnyTurn?: true | undefined;
  action: ScheduledTaskAction;
  agentConfig: ScheduledTaskAgentConfig;
  createdBy?: TurnInitiator | undefined;
  createdByContext?: TurnInitiatorContext | undefined;
  authorityRevision: number;
  executionDigest: string;
  targetSessionId: string | null;
  reusableSessionId: string | null;
  // The rig each run binds to (M3); active version resolved per fire. Null ⇒ rig-less.
  rigId: string | null;
  /** Vaults every run may resolve secret references from (the task vault is always included). */
  vaultPolicy?: VaultPolicy | undefined;
  metadata: Record<string, unknown>;
  /**
   * Present and true when the task was created locked: only its creator (the
   * same key or signed service identity) can change, run, resume or delete
   * it, never an agent. A workspace admin can still pause it.
   */
  creatorLocked?: true | undefined;
  createdAt: string;
  updatedAt: string;
  /** Read-only: what `refreshScheduledTaskAccess` would change, for a viewer who can act on it. */
  policyDrift?: ScheduledTaskPolicyDrift | null | undefined;
  /** Read-only: which accounts a run would use if it started now, for a viewer who can act on it. */
  accountPlan?: ScheduledTaskAccountPlan | undefined;
  /** Read-only: why it paused itself, or why its owner was told its runs keep failing. */
  blocker?: ScheduledTaskBlocker | undefined;
  /**
   * Read-only: its recent run history. On get, update, pause and resume; on
   * the list with `include: ["runSummary"]`. Null when it could not be read;
   * absent when not asked for, and from older servers.
   */
  runSummary?: ScheduledTaskRunSummary | null | undefined;
  /** Read-only: its event triggers and event run policy; absent without event triggers. */
  events?: ScheduledTaskEvents | undefined;
};

/** A run as an automation's run summary names it. */
export type ScheduledTaskRunSummaryRun = {
  id: string;
  status: ScheduledTaskRunStatus;
  triggerType: ScheduledTaskTriggerType;
  firedAt: string;
  completedAt: string | null;
  /** The run's stable reason code when it failed or was skipped. */
  error: string | null;
};

/**
 * An automation's recent run history: counts over its newest finished runs
 * (at most 20; success rate is `succeeded / (succeeded + failed)`), its newest
 * run of any status, and its newest failed run among its recent runs.
 */
export type ScheduledTaskRunSummary = {
  recent: { total: number; succeeded: number; failed: number; skipped: number };
  lastRun: ScheduledTaskRunSummaryRun | null;
  lastFailure: ScheduledTaskRunSummaryRun | null;
};

/**
 * What blocks a schedule. `paused`: no later run could start until a person
 * acts, so it paused itself; resume it once the cause is fixed. `notified`:
 * its scheduled runs kept failing or being skipped and its owner was told
 * once; it keeps running. `message` says what would unblock it.
 */
export type ScheduledTaskBlocker = {
  state: "paused" | "notified";
  /** Stable machine reason, such as `scheduled_session_paused`; tolerate new ones. */
  reason: string;
  message: string;
  /** The run that showed the blocker (the first of a failing streak). */
  runId: string;
  since: string;
};

/**
 * What an admin sees of someone else's Only me schedule: that it exists, whose
 * it is, how often it runs and what it costs. Never its name, prompt, settings
 * or runs.
 */
export type PrivateScheduledTaskSummary = {
  id: string;
  ownerSubjectId: string;
  /** The owner's display name or email, when known. */
  ownerName: string | null;
  status: ScheduledTaskStatus;
  schedule: ScheduledTaskScheduleSpec;
  lastRunAt: string | null;
  /** Usage of this schedule's runs over the last 30 days. */
  last30Days: { runs: number; creditUsd: number; estimatedProviderUsd: number };
  createdAt: string;
};

/**
 * What you still see of your own automation when it continues a chat somebody
 * else made Only me. Nothing about the chat or the runs.
 */
export type HiddenChatScheduledTask = {
  id: string;
  name: string;
  status: ScheduledTaskStatus;
  schedule: ScheduledTaskScheduleSpec;
  createdAt: string;
  lastRunAt: string | null;
};

/** One connector named in a scheduled task's access report. */
export type ScheduledTaskAccessConnector = {
  id: string;
  name: string;
};

/**
 * A schedule that follows the workspace's default connectors at each run,
 * the way a new chat does. Connectors a person turned off stay off.
 */
export type ScheduledTaskToolPolicy = {
  mode: "workspace_default";
  excludedMcpServerIds: string[];
};

/**
 * What a scheduled task's saved connectors and Opengeni tools lack compared
 * with what its owner would get by saving it again now, plus pinned accounts
 * that can no longer be used.
 */
export type ScheduledTaskPolicyDrift = {
  /** Workspace default connectors that new schedules get and this one lacks. */
  missingConnectors: ScheduledTaskAccessConnector[];
  /** Connectors this schedule names that this workspace no longer sets up; refresh drops them. */
  unavailableConnectors: ScheduledTaskAccessConnector[];
  /** Default Opengeni tools missing from an agent-created task's frozen tools. */
  missingOpenGeniTools: FirstPartyMcpToolName[];
  /** Connectors whose pinned account can no longer be used; runs continue without them. */
  unavailableAccounts: ScheduledTaskAccessConnector[];
  /** Whether this viewer may run the refresh (a signed-in person, not a key or agent). */
  canRefresh: boolean;
};

/** One connector account a scheduled run would act as. */
export type ScheduledTaskAccountPlanAccount = {
  connectionId: string;
  label: string;
  /** `personal`: the schedule owner's own account. `shared`: a workspace account. */
  scope: "personal" | "shared";
};

export type ScheduledTaskAccountPlanConnector = {
  id: string;
  name: string;
  /** The domain it reaches, such as `contoso.crm4.dynamics.com`; never a URL. Absent from older servers. */
  address?: string | undefined;
  /**
   * Whether a run starting now could use it: `ready`, `signed_out` (an account
   * a run would use stopped working; see `signedOutAccounts`),
   * `pin_unavailable` (a pinned account is gone) or `not_connected`. Tolerate
   * new values. Absent from older servers.
   */
  state?: "ready" | "signed_out" | "pin_unavailable" | "not_connected" | (string & {}) | undefined;
  /** `default`: the owner's current accounts at each run. `pinned`: only the accounts a person chose. */
  mode: "default" | "pinned";
  /** Accounts a run would use if it started now; empty when none can be used. */
  accounts: ScheduledTaskAccountPlanAccount[];
  /** Pinned accounts that can no longer be used; always empty in `default` mode. */
  unavailablePins: Array<{ connectionId: string }>;
  /** Accounts a run would use but whose sign-in stopped working. Absent from older servers. */
  signedOutAccounts?: ScheduledTaskAccountPlanSignedOutAccount[] | undefined;
};

/** An account a run would use whose sign-in stopped working; signing in again fixes it. */
export type ScheduledTaskAccountPlanSignedOutAccount = {
  connectionId: string;
  label: string;
  scope: "personal" | "shared";
  /** `needs_reauth`: someone must sign in again. Readers tolerate new values. */
  status: "needs_reauth" | (string & {});
};

/**
 * Which connector accounts a run of this schedule would use if it started
 * now, resolved at read time from the owner's live connections. Nothing here
 * is stored.
 */
export type ScheduledTaskAccountPlan = {
  connectors: ScheduledTaskAccountPlanConnector[];
};

/** Re-freeze with the caller's current authority; `executionDigest` is the reviewed head. */
export type RefreshScheduledTaskAccessRequest = {
  executionDigest: string;
  /** Default connectors and Opengeni tools to keep off; only narrows what the refresh adds. */
  leaveOut?:
    | {
        connectors?: string[] | undefined;
        openGeniTools?: FirstPartyMcpToolName[] | undefined;
      }
    | undefined;
};

// --- Scheduled tasks: requests + runs ----------------------------------------

/** Input shape for agent config on create/update (server applies defaults). */
export type ScheduledTaskAgentConfigInput = {
  /**
   * The workspace agent each run's chat is with (an agent's "Starts when"):
   * it runs with that agent's Instructions, Memory and Can use. An
   * automation's own chat is started with the agent and replaced when the
   * agent changes; an existing chat must be one of the agent's. Older servers
   * ignore it.
   */
  agentId?: string | undefined;
  /**
   * Agent configuration frozen into the schedule and used by every run;
   * omitted runs follow the workspace's agent defaults.
   */
  agent?: AgentConfigRequest | undefined;
  /** @deprecated Integration Knowledge sync was removed; servers refuse this with 410. It goes in the next SDK major. */
  knowledgeSource?: Extract<ScheduledTaskAction, { kind: "knowledge_source_sync" }> | undefined;
  prompt: string;
  resources?: ResourceRef[] | undefined;
  /**
   * Connectors added on top of the workspace defaults when `toolPolicy` is
   * set; otherwise the exact list. Omit both on a schedule that starts its
   * own session to follow the workspace defaults at each run.
   */
  tools?: ToolRef[] | undefined;
  /** Follow the workspace's default connectors at each run, except the excluded ones. */
  toolPolicy?: ScheduledTaskToolPolicy | undefined;
  metadata?: Record<string, unknown> | undefined;
  slackBotConnectionId?: string | undefined;
  /** Slack channel a person chose for this task's bot posts; requires slackBotConnectionId. */
  slackBotChannelId?: string | undefined;
  model?: string | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
  sandboxBackend?: SandboxBackend | undefined;
  /** Follow the workspace machine when creating each new run chat. */
  executionTarget?: "workspace_default" | undefined;
  machineTarget?: { targetSandboxId: string; workingDir?: string | undefined } | undefined;
  goal?: GoalSpec | undefined;
  executionClass?: "incident_telemetry" | undefined;
  incidentTelemetryPreflight?: IncidentTelemetryPreflightInput | undefined;
  maxNestedAgentDepth?: number | undefined;
  /**
   * Seconds a run's own turn may wait on a person (tool approval or structured
   * question, 60 s - 30 days) before the scheduler rejects the approval / skips
   * the question as a labelled system decision. Omitted: waits indefinitely.
   */
  approvalTimeoutSeconds?: number | undefined;
  /**
   * Whether each chat this task starts runs unattended: no person answers
   * during the run, so the agent is told to settle open choices itself and
   * report what is left for a person, and calls that need someone's approval
   * are refused instead of waiting. `true` or `false` is a fixed choice.
   * Omitted: unattended by default, unless `approvalTimeoutSeconds` is set;
   * the default ends when a person writes in the chat. A task that posts into
   * an existing chat follows that chat.
   */
  unattended?: boolean | undefined;
  bundledSkillIds?: BundledSkillId[] | undefined;
  /**
   * Remote MCP servers attached to each chat the task starts, as on session
   * create. Static headers are not stored: credentials come from the
   * workspace credential provider or `connectionRef`.
   */
  mcpServers?: ScheduledTaskMcpServer[] | undefined;
  /**
   * Memory, agent reach and inline Skills of each chat the task starts, as on
   * session create. Only a task that starts its own chats can carry them.
   */
  memoryScope?: SessionMemoryScope | undefined;
  agentAccess?: SessionAgentAccess | undefined;
  skills?: ScheduledTaskSkill[] | undefined;
  /**
   * Opengeni tools and permissions of each chat the task starts, as on
   * session create. Set once at creation (an update that names them is
   * refused); omitted, an agent's task keeps its own chat's selection and any
   * other task follows the defaults. Permissions must be held by the creating
   * credential. Only a task that starts its own chats can carry them.
   */
  firstPartyMcpTools?: FirstPartyMcpToolName[] | undefined;
  firstPartyMcpPermissions?: Permission[] | undefined;
};

export type CreateAgentScheduledTaskRequest = {
  agentLearning?: {
    scope: "workspace" | "personal";
    settings: import("../knowledge").AgentLearningOverrides;
  };
  name: string;
  schedule: ScheduledTaskScheduleSpec;
  /** Who can see it. Omitted: everyone in the workspace. */
  visibility?: SessionVisibility | undefined;
  action?: { kind: "agent_turn" } | undefined;
  runMode?: ScheduledTaskRunMode | undefined;
  targetSessionId?: string | null | undefined;
  /**
   * Connector accounts a person pins for a schedule that starts its own
   * session (never an existing-chat schedule, never an agent).
   */
  pinnedAccounts?: McpConnectionAccountSelection[] | undefined;
  /** Skip an occurrence instead of running without an unusable pinned account. */
  pinnedAccountsRequired?: boolean | undefined;
  overlapPolicy?: ScheduledTaskOverlapPolicy | undefined;
  /**
   * With `steer`, for runs that continue a chat: a run also takes over from a
   * turn someone else started, at its next model step.
   */
  steersAnyTurn?: boolean | undefined;
  agentConfig: ScheduledTaskAgentConfigInput;
  /** Event triggers and the event run policy. Use schedule `{ type: "manual" }` for an event-only automation. */
  events?: ScheduledTaskEventsInput | undefined;
  status?: ScheduledTaskStatus | undefined;
  /**
   * Sandbox Environment each run binds to; its active version is resolved per
   * fire. Omit to resolve it once at create: the workspace default (none for a
   * Connected Machine task), or the target session's own environment for an
   * existing-session task. `null` means none.
   */
  rigId?: string | null | undefined;
  /** Vault narrowing for every run; omission adds none. */
  vaultPolicy?: VaultPolicy | undefined;
  metadata?: Record<string, unknown> | undefined;
  /**
   * Lock the task to its creator: only the same key or signed service
   * identity can later change, run, resume or delete it, and no agent can.
   * A workspace admin can still pause it. Set once at creation.
   */
  creatorLocked?: boolean | undefined;
  /**
   * `workspace` makes a schedule nobody owns: its runs use only workspace
   * connections and secrets and can't notify anyone, and anyone who can
   * manage automations may change it. Omitted or `creator`: the person who
   * saves it owns it. Only a signed-in person (or a key or service) may
   * choose it. Set once at creation.
   */
  runAs?: ScheduledTaskRunAs | undefined;
};

/** @deprecated Integration Knowledge sync was removed; servers refuse this with 410. It goes in the next SDK major. */
export type CreateKnowledgeSourceSyncScheduledTaskRequest = {
  name: string;
  schedule: ScheduledTaskScheduleSpec;
  action: Extract<ScheduledTaskAction, { kind: "knowledge_source_sync" }>;
  overlapPolicy?: "skip" | "buffer_one" | undefined;
  status?: ScheduledTaskStatus | undefined;
  metadata?: Record<string, unknown> | undefined;
};

/** Send a scheduled message using the destination chat’s current execution settings. */
export type CreateSessionScheduledTaskRequest = {
  name: string;
  schedule: ScheduledTaskScheduleSpec;
  prompt: string;
  targetSessionId: string;
  /** A schedule posting into an Only me chat is always Only me. */
  visibility?: SessionVisibility | undefined;
  runMode?: "existing_session" | undefined;
  overlapPolicy?: ScheduledTaskOverlapPolicy | undefined;
  /** Also take over from a turn someone else started; see the agent-task request. */
  steersAnyTurn?: boolean | undefined;
  status?: ScheduledTaskStatus | undefined;
  /** Event triggers that also post into the chat; `once` makes this a "wake me when". */
  events?: ScheduledTaskEventsInput | undefined;
  metadata?: Record<string, unknown> | undefined;
  /** Lock the task to its creator; see the agent-task request. */
  creatorLocked?: boolean | undefined;
  /** `workspace` makes a schedule nobody owns; see the agent-task request. */
  runAs?: ScheduledTaskRunAs | undefined;
};

export type CreateScheduledTaskRequest =
  | CreateSessionScheduledTaskRequest
  | CreateAgentScheduledTaskRequest
  | CreateKnowledgeSourceSyncScheduledTaskRequest;

export type UpdateScheduledTaskRequest = {
  expectedExecutionDigest?: string | undefined;
  adoptSessionSettings?: true | undefined;
  /** Lossless message edit. All omitted configuration is preserved. */
  prompt?: string | undefined;
  name?: string | undefined;
  schedule?: ScheduledTaskScheduleSpec | undefined;
  runMode?: ScheduledTaskRunMode | undefined;
  targetSessionId?: string | null | undefined;
  /** Change who can see it. Only the owner can; a schedule posting into an Only me chat stays Only me. */
  visibility?: SessionVisibility | undefined;
  /** Replace the person-pinned accounts; `[]` unpins every connector. Omitted keeps the pins. */
  pinnedAccounts?: McpConnectionAccountSelection[] | undefined;
  /** Skip occurrences instead of running without an unusable pinned account. */
  pinnedAccountsRequired?: boolean | undefined;
  overlapPolicy?: ScheduledTaskOverlapPolicy | undefined;
  /** With `steer`: a run also takes over from a turn someone else started. */
  steersAnyTurn?: boolean | undefined;
  action?: ScheduledTaskAction | undefined;
  agentConfig?: ScheduledTaskAgentConfigInput | undefined;
  /** Lossless model defaults patch; cannot be combined with agentConfig replacement.
   * Existing target/reusable sessions retain their own model and reasoning. */
  agentConfigPatch?:
    | {
        prompt?: string | undefined;
        model?: string | undefined;
        reasoningEffort?: ReasoningEffort | undefined;
        /** The agent each run's chat is with; null runs without one. */
        agentId?: string | null | undefined;
      }
    | undefined;
  status?: ScheduledTaskStatus | undefined;
  // The rig each run binds to (M3); active version resolved per fire.
  rigId?: string | null | undefined;
  /** Vault narrowing for every run. */
  vaultPolicy?: VaultPolicy | undefined;
  /** Replace the event triggers and event run policy; `{ triggers: [] }` removes every trigger. */
  events?: ScheduledTaskEventsInput | undefined;
  metadata?: Record<string, unknown> | undefined;
};

export type ScheduledTaskRunStatus = "queued" | "dispatched" | "succeeded" | "skipped" | "failed";

/** @deprecated Integration Knowledge sync was removed; current servers never return it. It goes in the next SDK major. */
export type KnowledgeSourceSyncRunSummary = {
  phase: "queued" | "inventory" | "transfer" | "index" | "checkpoint" | "completed" | "failed";
  scanned: number;
  imported: number;
  unchanged: number;
  skipped: number;
  failed: number;
  bytes: number;
  providerRequests: number;
  elapsedMs: number;
  indexed: number;
  aclPending: number;
  retryable: boolean;
  limitReached: "items" | "bytes" | "file_bytes" | "provider_requests" | "elapsed_time" | null;
  checkpointed: boolean;
  reconnectRequired: boolean;
  failures: Array<{
    externalObjectId: string;
    code:
      | "authority_changed"
      | "connection_reconnect_required"
      | "provider_unavailable"
      | "provider_rejected"
      | "provider_payload_invalid"
      | "content_unsupported"
      | "content_too_large"
      | "resource_limit"
      | "item_processing_failed"
      | "indexing_failed"
      | "internal_failure";
    retryable: boolean;
    message: string;
  }>;
};

export type ScheduledTaskTriggerType =
  | "scheduled"
  | "manual"
  | "initial"
  | "provider_event"
  | "retry"
  | "repair"
  | "event";

export type ScheduledTaskRun = {
  id: string;
  accountId: string;
  workspaceId: string;
  taskId: string;
  taskAuthorityRevision: number | null;
  taskExecutionDigest: string | null;
  status: ScheduledTaskRunStatus;
  triggerType: ScheduledTaskTriggerType;
  scheduledAt: string | null;
  firedAt: string;
  sessionId: string | null;
  /** The run worked in a chat that has since been deleted. Absent otherwise. */
  sessionDeleted?: true | undefined;
  triggerEventId: string | null;
  actionKind: "agent_turn" | "knowledge_source_sync" | "app_sync";
  knowledgeSyncRunId: string | null;
  knowledgeSummary: KnowledgeSourceSyncRunSummary | null;
  /** App data sync runs: what the run read and wrote. */
  syncSummary?:
    | {
        received: number;
        written: number;
        skipped: number;
        truncated: boolean;
        people: { total: number; failed: number } | null;
      }
    | null
    | undefined;
  completedAt: string | null;
  error: string | null;
  admissionDiagnostic?:
    | {
        version: 1;
        reason:
          | "selected_account_unavailable"
          | "owner_access_unavailable"
          | "ambiguous_account"
          | "parent_accounts_required"
          | "selection_unavailable";
        accounts: Array<{
          serverId: string;
          connectionId: string | null;
          reason:
            | "connector_unavailable"
            | "account_not_visible"
            | "account_inactive"
            | "account_mismatch"
            | "selection_unavailable";
        }>;
      }
    | null
    | undefined;
  /**
   * Pinned connector accounts this run could not use. The run went ahead
   * without those connectors; no other account was used in their place.
   */
  degradedAccounts?:
    | Array<{
        serverId: string;
        connectionId: string | null;
        reason:
          | "connector_unavailable"
          | "account_not_visible"
          | "account_inactive"
          | "account_mismatch"
          | "selection_unavailable"
          | "owner_access_unavailable";
      }>
    | undefined;
  /**
   * Why the scheduler refused this occurrence before running it; `error`
   * equals `reason`. `retryable: true` (status `skipped`): a later occurrence
   * runs once the condition clears. `retryable: false` (status `failed`):
   * every occurrence is refused until the task or a resource it names changes.
   */
  admissionRefusal?: ScheduledTaskAdmissionRefusal | null | undefined;
  /** Only for an automation that interrupts its chat: what this run did there. */
  steerOutcome?: ScheduledTaskRunSteerOutcome | undefined;
  /**
   * This dispatched run's own turn is waiting on a person (tool approval or
   * structured question) since `since`; `expiresAt` is when the task's
   * `approvalTimeoutSeconds` answers for it (null: waits indefinitely).
   */
  awaitingHuman?: ScheduledTaskRunAwaitingHuman | null | undefined;
  createdAt: string;
  updatedAt: string;
  /** Connectors this run could not use; projected only for a viewer who can act on the task. */
  accessFailures?: ScheduledTaskRunAccessFailure[] | undefined;
  /** Event runs only: the trigger and events that caused the run. */
  eventOccurrence?: ScheduledTaskRunEventOccurrence | null | undefined;
};

export type ScheduledTaskRunAwaitingHuman = {
  since: string;
  expiresAt: string | null;
};

export type ScheduledTaskAdmissionRefusal = {
  version: 1;
  reason:
    | "scheduled_authority_unavailable"
    | "machine_target_unavailable"
    | "machine_enrollment_inactive"
    | "variable_set_unavailable"
    | "rig_version_unavailable"
    | "scheduled_model_unavailable"
    | "insufficient_credits"
    | "monthly_model_cost_limit"
    | "monthly_agent_run_limit"
    | (string & {});
  retryable: boolean;
};

export type ScheduledTaskAccessFailureReason =
  | "missing_connection"
  | "expired"
  | "insufficient_scope"
  | "refresh_failed"
  | "personal_authority_unavailable"
  | "unsupported_auth"
  | "resource_scope_unavailable"
  | "designated_credential_unavailable"
  | "account_scope_fixed";

/** A connector a scheduled run's own turn could not use (a `tool.auth_needed` fact). */
export type ScheduledTaskRunAccessFailure = {
  serverId: string;
  name: string;
  providerDomain: string;
  reason: ScheduledTaskAccessFailureReason;
  count: number;
  firstOccurredAt: string;
};

/**
 * A schedule that needs its owner's attention: its latest run failed closed on
 * connector access (`runId`, `failures`), and/or a pinned connector account can
 * no longer be used (`unavailableAccounts`; runs continue without that
 * connector unless the schedule requires its pins; `runId` and `firedAt` are
 * null when only this applies).
 */
export type ScheduledTaskAccessAttention = {
  taskId: string;
  taskName: string;
  /** The task head this item was computed against; a new head is a new notice. */
  executionDigest: string;
  runId: string | null;
  firedAt: string | null;
  failures: ScheduledTaskRunAccessFailure[];
  unavailableAccounts: ScheduledTaskAccessConnector[];
  /** The latest run is waiting on a person (tool approval or question) right now. */
  awaitingHuman?: ScheduledTaskRunAwaitingHuman | null | undefined;
};

export type ListScheduledTaskAccessAttentionResponse = {
  tasks: ScheduledTaskAccessAttention[];
};
