import type {
  ClaudeExtraUsage,
  ClaudeLimitResets,
  ClaudeServiceState,
  ClaudeSurfaceUsageWindow,
  ClaudeUsageLimit,
  ClaudeWallReset,
} from "@opengeni/contracts";
import type { ClientModel } from "./models";

export type ClaudeUsageWindow = {
  id:
    | "five_hour"
    | "seven_day"
    | "seven_day_opus"
    | "seven_day_sonnet"
    | "seven_day_fable"
    | "seven_day_overage_included"
    | "overage";
  usedPercent: number | null;
  resetsAt: string | null;
  status: "allowed" | "allowed_warning" | "rejected" | null;
  observedAt: string;
  source?: "response_headers" | "provider" | undefined;
};

export type ClaudeUsageRequestStatus = {
  status: ClaudeUsageWindow["status"];
  resetsAt: string | null;
  representativeClaim: ClaudeUsageWindow["id"] | null;
  overageStatus: ClaudeUsageWindow["status"];
  overageResetsAt: string | null;
  upstreamModelId: string | null;
  observedAt: string;
  source?: "response_headers" | "provider" | undefined;
};

export type ClaudeSubscriptionUsage = {
  connected: boolean;
  credentialVersion: number | null;
  windows: ClaudeUsageWindow[];
  observedAt: string | null;
  source: "response_headers" | "provider" | null;
  refreshStatus: "not_checked" | "available" | "scope_required" | "unavailable" | "reconnect";
  refreshCheckedAt: string | null;
  requestStatus?: ClaudeUsageRequestStatus | null | undefined;
  requestRestrictions?: ClaudeUsageRequestStatus[] | undefined;
  /** Limit reset grants Claude offers the account (absent: not read yet). */
  limitResets?: ClaudeLimitResets | null | undefined;
  /** The at-the-limit reset program, read only while the account is at a limit. */
  wallReset?: ClaudeWallReset | null | undefined;
  /** Claude's limit list, with each scoped limit's share of the weekly limit. */
  limits?: ClaudeUsageLimit[] | undefined;
  /** Paid usage credits. Absent or null: not reported, so unknown (never off). */
  extraUsage?: ClaudeExtraUsage | null | undefined;
  /** Weekly limits of other Claude surfaces, for information only. */
  surfaceWindows?: ClaudeSurfaceUsageWindow[] | undefined;
  /** Service state from the newest model response (fallback, overage, slow tier, grace). */
  serviceState?: ClaudeServiceState | null | undefined;
};

/**
 * Connection state of a workspace's Codex (ChatGPT) subscription, returned by
 * `GET /v1/workspaces/:id/codex/status`. `models` are the codex models the
 * workspace can select (projected as ClientModel under their own "no credits"
 * provider group), present only while connected.
 */
export type CodexConnectionStatus = {
  connected: boolean;
  plan?: string | null;
  valid?: boolean;
  expiresAt?: string | null;
  lastError?: string | null;
  models?: ClientModel[];
  /** The account a session runs on when unpinned (label for the in-session indicator). */
  activeAccount?: {
    id: string;
    label?: string | null;
    chatgptAccountId?: string | null;
  } | null;
  /** Live model-catalog probe result for the active account only. */
  activeAccountValid?: boolean;
  /** Cached readiness of any account in the effective worker pool. */
  poolReady?: boolean;
  /** Cached unpinned worker routability; rotation-off remains active-pointer-only. */
  workerRoutable?: boolean;
  /** How many Codex accounts the workspace has connected. */
  accountCount?: number;
  source?: WorkspaceCodexSubscriptionSource;
};

/**
 * `automatic`: Codex is on here; `disabled`: off. The older `workspace` and
 * `organization` values are accepted and mean on.
 */
export type WorkspaceCodexSubscriptionMode =
  | "automatic"
  | "workspace"
  | "organization"
  | "disabled";

export type WorkspaceCodexSubscriptionSource = {
  accountId: string;
  workspaceId: string;
  workspaceKind: "personal" | "shared";
  mode: WorkspaceCodexSubscriptionMode;
  effectiveSource: "workspace" | "organization" | "disabled";
  workspaceAvailable: boolean;
  organizationAvailable: boolean;
  /** @deprecated Always false: no account is set aside. Absent from older servers. */
  workspaceSetAside?: boolean;
  /**
   * How many organization accounts reach this workspace (accounts limited to
   * chosen people aside). Absent from older servers.
   */
  organizationCount?: number;
};

/**
 * One normalized Codex usage window (5h or weekly), camelCase end-to-end (the
 * route normalizes server-side; the web layer never re-hand-types snake_case).
 * `percent` is authoritative; used/limit/remaining are a synthesized 0–100 scale
 * (limit = 100) because the provider gives only a percentage. `remaining =
 * 100 - percent` is the P3 rotation key. Identify the window by `limitWindowSeconds`
 * (18000 ⇒ 5h, 604800 ⇒ weekly), never by position.
 */
export type CodexUsageWindow = {
  used: number;
  limit: number;
  remaining: number;
  percent: number;
  resetAt: string | null;
  resetAfterSeconds: number | null;
  limitWindowSeconds: number;
};

/** The normalized usage payload for one account — the P2/P3 contract. */
export type CodexUsagePayload = {
  status: "ok" | "limit_reached" | "error" | "no-data";
  planType: string | null;
  fiveHour: CodexUsageWindow | null;
  weekly: CodexUsageWindow | null;
  limitReached: boolean;
  fetchedAt: string;
  /** Authoritative count-only summary from /wham/usage; never synthesized rows. */
  rateLimitResetCredits?: { availableCount: number; credits: null } | null;
  /** Present only on an auth/refresh failure path. */
  reason?: "needs_relogin";
  additionalLimits?: Array<{
    limitName: string;
    meteredFeature: string;
    fiveHour: CodexUsageWindow | null;
    weekly: CodexUsageWindow | null;
    unknownWindowExhausted: boolean;
    /** The provider flags this feature limit as spent. */
    limitReached?: boolean;
  }>;
  credits?: {
    hasCredits: boolean;
    unlimited: boolean;
    overageLimitReached: boolean;
    balance: string | null;
  };
};

/** One model a Codex account's current ChatGPT plan was proven not to include. */
export type CodexPlanExcludedModel = {
  /** Product model id, for example `codex/gpt-6-sol`. */
  model: string;
  /** Display name, for example "GPT-6 Sol". */
  label: string;
  excludedAt: string;
  retryAfter: string;
};

/** One connected Codex (ChatGPT) account in a workspace (multi-account P1). Metadata only. */
export type CodexAccount = {
  id: string;
  source?: "workspace" | "organization";
  /**
   * Organization list only: shared workspaces that list the account among
   * their own (it was connected there).
   */
  ownInWorkspaceIds?: string[];
  /** The organization's list only: who the account reaches. */
  reach?: SubscriptionAccountReach;
  /**
   * The workspace whose own account this is, or null for the organization's
   * and personal accounts. In another workspace's list it was shared there by
   * its owner, and that workspace can only remove it. Absent from older servers.
   */
  ownerWorkspaceId?: string | null;
  chatgptAccountId?: string | null;
  label?: string | null;
  email?: string | null;
  plan?: string | null;
  /** When the provider last confirmed `plan` (connect, token refresh, or usage read). */
  planCheckedAt?: string | null;
  /** Plan before the most recent observed plan change, and when that change was seen. */
  planChangedFrom?: string | null;
  planChangedAt?: string | null;
  /**
   * Models the current plan was proven not to include. Each is skipped by
   * automatic selection until `retryAfter` (one request then re-checks it), or
   * until a different plan is observed, for example after refreshing usage.
   */
  planExcludedModels?: CodexPlanExcludedModel[];
  status: "active" | "needs_relogin" | "error";
  active: boolean;
  expiresAt?: string | null;
  lastRefreshAt?: string | null;
  /** When the account was last signed in (connected or reconnected); null when unknown. */
  signedInAt?: string | null;
  lastError?: string | null;
  // P2 CACHED usage (built from the persisted columns; renders bars off
  // listCodexAccounts with no second call). null until the first live refresh.
  fiveHour?: CodexUsageWindow | null;
  weekly?: CodexUsageWindow | null;
  usageCheckedAt?: string | null;
  // P3 rotation cooldown: ISO timestamp until which this account is cooling-down
  // (rotated-off after a usage cap). null/absent ⇒ not cooling.
  exhaustedUntil?: string | null;
  /** Controls only NEW automatic allocations. */
  extraCreditsEnabled?: boolean;
  extraCreditsVersion?: number;
  extraCreditsUpdatedAt?: string | null;
  allocatorEnabled: boolean;
  /** Independent OCC sequence; credential/token `version` is never exposed. */
  allocatorVersion: number;
  allocatorUpdatedAt?: string | null;
  /** Cached authoritative summary count, never detailed redemption authority. */
  resetCreditAvailableCount?: number | null;
  resetCreditsCheckedAt?: string | null;
  /** True when this exact credential is the workspace's independent Apps credential. */
  appsDesignated: boolean;
  /** True only for the scoped managed human who connected it. */
  canEnableApps: boolean;
};

export type CodexResetCredit = {
  id: string;
  resetType: "codexRateLimits" | "unknown";
  status: "available" | "redeeming" | "redeemed" | "unknown";
  /** Unix seconds from the provider contract. */
  grantedAt: number;
  /** Unix seconds, or null when the provider reports no expiry. */
  expiresAt: number | null;
  title: string | null;
  description: string | null;
  /** True only for fresh, complete, owning-human provider detail. */
  actionable: boolean;
};

/** Owning-human recovery metadata. It contains no token, browser-session hash, or provider key. */
export type CodexResetRedemptionRecovery = {
  attemptId: string;
  creditId: string;
  status: "provider_started" | "completed";
  outcome: "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed" | null;
  providerStartedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CodexAccountOverview = {
  accountId: string;
  usage: {
    source: "provider" | "cache" | "none";
    fetchedAt: string | null;
    stale: boolean;
    error: string | null;
    value: CodexUsagePayload | null;
  };
  resetCredits: {
    source: "provider" | "cache" | "none";
    fetchedAt: string | null;
    stale: boolean;
    error: string | null;
    detailState: "detailed" | "count_only" | "capped" | "unsupported" | "unknown" | "error";
    detailsComplete: boolean;
    availableCount: number | null;
    credits: CodexResetCredit[];
  };
  canRedeem: boolean;
  /** Secret-free reason redemption is owner-actionable or view-only. */
  redemptionAccess: {
    ownership: "current_human" | "unowned" | "different_human" | "managed_human_unavailable";
    /** A direct managed-cookie admin may claim only an unowned same-provider row by reconnecting. */
    canClaimUnownedViaReconnect: boolean;
  };
  /** Owning managed-cookie human may replay durable completion without a healthy provider token. */
  canResumeRedemption: boolean;
  /** Durable owner-scoped ambiguity/completion discovery; never redemption authority for agents. */
  redemptions: CodexResetRedemptionRecovery[];
};

/** Independently settled live overview keyed by workspace credential id. */
export type CodexOverviewResponse = {
  accounts: Record<string, CodexAccountOverview>;
};

export type CodexAllocatorUpdate = {
  allocatorEnabled: boolean;
  allocatorVersion: number;
  allocatorUpdatedAt: string | null;
  changed: boolean;
};

/** Per-workspace Codex rotation/active settings. New servers return `sharded`. */
export type CodexRotationSettings = {
  rotationEnabled: boolean;
  rotationStrategy: "sharded" | "most_remaining" | "round_robin" | "drain_then_next";
  activeCredentialId: string | null;
};

/** GET /codex/accounts — the accounts list + the workspace active pointer + settings. */
export type CodexAccountsResponse = {
  accounts: CodexAccount[];
  activeAccountId: string | null;
  source?: WorkspaceCodexSubscriptionSource;
  /** Added by Apps-aware servers; absent on older same-major deployments. */
  apps?: {
    available: boolean;
    credentialId: string | null;
    version: number;
    designatedAt: string | null;
    canDisable: boolean;
  };
  settings: CodexRotationSettings;
};

export type OrganizationCodexAccountsResponse = Omit<CodexAccountsResponse, "apps" | "source">;

/** Session-authorized choices: the accepted pool for a capacity wait, otherwise
 * the current pool for the next turn. Current execution may use another pool. */
export type SessionCodexAccountsResponse = Omit<CodexAccountsResponse, "apps" | "source"> & {
  currentSelection: { credentialId: string | null; waiting: boolean } | null;
  currentAccount: CodexAccount | null;
  pinnedAccountId: string | null;
  lastAccountId: string | null;
};

export type CodexAppsUpdate = {
  credentialId: string | null;
  version: number;
  designatedAt: string | null;
  changed: boolean;
};

/** Payload of a `codex.account.switched` session event. */
export type CodexAccountSwitchedPayload = {
  fromAccountId: string | null;
  toAccountId: string;
  reason: "manual" | "exhausted" | "rotation";
};

/** Device-code start: show `userCode` at `verificationUri`, then poll with `state`. */
export type CodexConnectStart = {
  userCode: string;
  verificationUri: string;
  intervalSeconds: number;
  state: string;
};

/** Poll result: keep polling on `pending`, restart on `expired`, done on `connected`. */
export type CodexConnectPoll =
  | { status: "pending" }
  | { status: "expired" }
  | {
      status: "connected";
      plan?: string | null;
      accountId?: string;
      isActive?: boolean;
      /**
       * Opengeni's Codex models this account offers, read once from its live
       * model list at connect time. Absent when that read failed.
       */
      models?: Array<{ id: string; label: string }>;
    };

/**
 * Who an account in the organization's list reaches: the workspace that owns
 * it (its own account, used only there), every workspace including new ones,
 * chosen shared workspaces, Personal workspaces, or chosen people.
 */
export type SubscriptionAccountReach = {
  /** The workspace whose own account this is, or null for an organization account. */
  ownerWorkspaceId: string | null;
  /** Every shared workspace, including ones created later. */
  everyWorkspace: boolean;
  /** The shared workspaces it reaches, when not every one. */
  workspaceIds: string[];
  /** Every Personal workspace. */
  personalWorkspaces: boolean;
  /** How many chosen people, or null when it is not limited to people. */
  people: number | null;
};

/** Explicit authority of one connected SuperGrok/xAI subscription account. */
export type SuperGrokAccountScope = "workspace" | "user" | "organization";

/** Metadata-only connected SuperGrok account. Secret OAuth material never crosses the API. */
export type SuperGrokAccount = {
  id: string;
  /** The organization's list only: who the account reaches. */
  reach?: SubscriptionAccountReach;
  plan?: string | null;
  scope: SuperGrokAccountScope;
  subject: string;
  email?: string | null;
  label?: string | null;
  status: "active" | "needs_relogin" | "error";
  active: boolean;
  expiresAt?: string | null;
  lastRefreshAt?: string | null;
  /** When the account was last signed in (connected or reconnected); null when unknown. */
  signedInAt?: string | null;
  lastError?: string | null;
  allocatorEnabled: boolean;
  allocatorVersion: number;
  allocatorUpdatedAt?: string | null;
  exhaustedUntil?: string | null;
  quota?: {
    usedPercent: number | null;
    periodStart: string | null;
    periodEnd: string | null;
    subscriptionTier: string | null;
    checkedAt: string | null;
  } | null;
};

export type SuperGrokRotationSettings = {
  rotationEnabled: boolean;
  rotationStrategy: "sharded";
  activeCredentialId: string | null;
};

/** GET /supergrok/accounts — visible accounts plus the workspace active pointer. */
export type SuperGrokAccountsResponse = {
  source?: "workspace" | "user" | "organization";
  organizationId?: string;
  accounts: SuperGrokAccount[];
  activeAccountId: string | null;
  settings: SuperGrokRotationSettings;
};

export type SuperGrokConnectionStatus = {
  connected: boolean;
  valid?: boolean;
  accountCount?: number;
  models?: ClientModel[];
  activeAccount?: {
    id: string;
    label?: string | null;
    subject?: string | null;
    scope: SuperGrokAccountScope;
  } | null;
};

/** Workspace is the deliberately simple/default connection authority. */
export type SuperGrokConnectStart = {
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string | null;
  intervalSeconds: number;
  expiresInSeconds: number;
  scope: SuperGrokAccountScope;
  state: string;
};

export type SuperGrokConnectPoll =
  | { status: "pending" | "slow_down"; intervalSeconds?: number }
  | { status: "expired" | "denied" }
  | {
      status: "connected";
      accountId: string;
      scope: SuperGrokAccountScope;
      isActive: boolean;
      email?: string | null;
    };

export type SuperGrokAllocatorUpdate = {
  allocatorEnabled: boolean;
  allocatorVersion: number;
  allocatorUpdatedAt: string | null;
  changed: boolean;
};

/** Remaining usage/limits for one account. `usage` is the normalized P2 payload. */
export type CodexUsage = {
  status: "ok" | "limit_reached" | "error" | "no-data";
  usage: CodexUsagePayload | null;
};

/** Batched live-refresh response, keyed by credential id; each entry independently statused. */
export type CodexUsageMap = Record<string, CodexUsage>;
