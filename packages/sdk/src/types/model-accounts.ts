import type { LatencyMode, ReasoningEffort } from "./models";

/** A model-account setting an organization sets, and may lock for every workspace. */
export type ModelAccountSettingKey =
  | "rotation"
  | "providers"
  | "crossProviderFailover"
  | "fallbackOrder"
  | "personalConnectionsAllowed"
  | "personalFallbackAllowed";

/**
 * Where an effective value comes from: the organization, this workspace's
 * override, or the organization with a lock workspaces cannot override.
 */
export type ModelAccountSettingSource = "organization" | "workspace" | "locked";

export type ModelAccountRotationMode = "spread" | "primary_first";

/** Effective model-account settings. */
export type ModelAccountSettingValues = {
  /** How the shared core spreads load across eligible accounts, per provider. */
  rotation: Record<
    string,
    {
      mode: ModelAccountRotationMode;
      primaryConnectionId?: string | null | undefined;
    }
  >;
  providers: Record<
    string,
    {
      /** @deprecated Never set: every account that reaches a workspace serves it. */
      inferenceSource?: "automatic" | "workspace" | "organization" | undefined;
      /** @deprecated Always true: every account that reaches a workspace serves it. */
      useOrganizationAccounts: boolean;
      enabled: boolean;
    }
  >;
  crossProviderFailover: boolean;
  /**
   * Ordered fallback models for a preferred model. A route entry
   * (`"organization-openai/*": ["organization-azure-openai/*"]`) names the
   * organization API-key routes that serve the same model when the route's
   * provider account is exhausted; chats switch back once it works again.
   */
  fallbackOrder: Record<string, string[]>;
  personalConnectionsAllowed: boolean;
  /** Permit a person's opt-in fallback; accepted background work retains its captured authority. */
  personalFallbackAllowed: boolean;
};

/** One source per setting and, for map-valued settings, per entry. */
export type ModelAccountSettingsView = {
  values: ModelAccountSettingValues;
  sources: Record<ModelAccountSettingKey, ModelAccountSettingSource>;
  entrySources: {
    rotation: Record<string, "organization" | "workspace">;
    providers: Record<string, "organization" | "workspace">;
    fallbackOrder: Record<string, "organization" | "workspace">;
  };
};

/** `GET/PATCH /v1/organizations/:id/model-account-settings` (owners and admins). */
export type OrganizationModelAccountSettings = {
  organizationId: string;
  values: ModelAccountSettingValues;
  locked: ModelAccountSettingKey[];
  version: number;
  updatedAt: string | null;
  /**
   * False when this deployment doesn't switch models when subscriptions run
   * out, so `crossProviderFailover` has no effect here. Absent from older servers.
   */
  crossProviderFailoverAvailable?: boolean | undefined;
};

/**
 * Organization change: omitted fields are kept; `fallbackOrder` and `locked`
 * replace the stored value. Locking a setting clears every workspace override of it.
 */
export type UpdateOrganizationModelAccountSettingsRequest = {
  crossProviderFailover?: boolean | undefined;
  fallbackOrder?: Record<string, string[]> | undefined;
  personalConnectionsAllowed?: boolean | undefined;
  personalFallbackAllowed?: boolean | undefined;
  rotation?: Record<string, { mode: ModelAccountRotationMode }> | undefined;
  locked?: ModelAccountSettingKey[] | undefined;
  /** Refuse the write (409) if the settings changed since this version was read. */
  expectedVersion?: number | undefined;
};

/** `GET/PATCH /v1/workspaces/:id/model-account-settings`. */
export type WorkspaceModelAccountSettings = ModelAccountSettingsView & {
  workspaceId: string;
  locked: ModelAccountSettingKey[];
  /** The workspace's stored overrides; null follows the organization. */
  overrides: {
    rotation: Record<string, unknown> | null;
    providers: Record<string, unknown> | null;
    crossProviderFailover: boolean | null;
    fallbackOrder: Record<string, string[]> | null;
    personalConnectionsAllowed: boolean | null;
    personalFallbackAllowed: boolean | null;
  };
  version: number;
  updatedAt: string | null;
  canEdit: boolean;
  /** As on the organization's settings: false when switching models is off here. */
  crossProviderFailoverAvailable?: boolean | undefined;
};

/**
 * Workspace change: `null` follows the organization again; `fallbackOrder`
 * and `rotation` change entry by entry. A locked setting answers 409.
 */
export type UpdateWorkspaceModelAccountSettingsRequest = {
  crossProviderFailover?: boolean | null | undefined;
  personalConnectionsAllowed?: boolean | null | undefined;
  personalFallbackAllowed?: boolean | null | undefined;
  fallbackOrder?: Record<string, string[] | null> | null | undefined;
  rotation?: Record<string, { mode: ModelAccountRotationMode } | null> | null | undefined;
  expectedVersion?: number | undefined;
};

/** Every shared workspace's effective settings and sources, one page. */
export type ModelAccountSettingsOverview = {
  organization: OrganizationModelAccountSettings;
  workspaces: (ModelAccountSettingsView & {
    workspaceId: string;
    name: string;
  })[];
  nextCursor: string | null;
};

/** Why a listed model account cannot be chosen for this session. */
export type ModelAccountChoiceRefusal =
  | "inactive"
  | "personal_not_allowed"
  | "personal_not_owner_work"
  | "session_has_no_owner";

/**
 * Cached usage, not a live check or a promise of available capacity. Source/time
 * describe the snapshot, not each retained window. A past reset does not prove replenishment.
 */
export type ModelAccountUsageSnapshot = {
  /** Snapshot-level time, not the observation time of every retained window. */
  observedAt: string | null;
  source: "usage_endpoint" | "response_headers" | "refusal" | null;
  windows: Array<{
    id: string;
    /** Null means unknown; values over 100 can represent overage. */
    usedPercent: number | null;
    resetsAt: string | null;
    status: "ok" | "warning" | "exhausted" | "unknown";
  }>;
  exhaustedUntil: string | null;
  exhaustedKind: "quota" | "rate_limit" | null;
};

/** An already-visible account, with optional cached usage (never an eligibility decision). */
export type ModelAccountChoiceOption = {
  provider: string;
  connectionId: string;
  label: string | null;
  accountEmail: string | null;
  planType: string | null;
  status: string;
  personal: boolean;
  source: "workspace" | "organization" | "personal";
  allowedModelIds: string[] | null;
  choosable: boolean;
  refusal: ModelAccountChoiceRefusal | null;
  /** Omitted on older servers; null means no decodable stored snapshot. Readings may be partial or stale. */
  usage?: ModelAccountUsageSnapshot | null | undefined;
};

/** A session's current account, what it may switch to, and the effective personal settings. */
export type SessionModelAccountChoiceResponse = {
  /** Last committed placement; neither queued account choices nor unplaced proposals are serving truth. */
  serving?:
    | {
        turnId: string;
        provider: string;
        connectionId: string | null;
        modelId: string;
        preferredModelId: string;
        reasoningEffort: ReasoningEffort;
        latencyMode: LatencyMode;
      }
    | null
    | undefined;
  /** The session's account when it has bindings for one provider only; else null (see `bindings`). */
  binding: {
    provider: string;
    connectionId: string | null;
    choice: "explicit" | "automatic";
  } | null;
  /** One binding per provider. */
  bindings: {
    provider: string;
    connectionId: string | null;
    choice: "explicit" | "automatic";
  }[];
  accounts: ModelAccountChoiceOption[];
  personal: {
    connectionsAllowed: boolean;
    fallbackAllowed: boolean;
    fallbackOptIn: boolean;
  };
};

/**
 * A connection becomes the choice for its provider; other providers' choices
 * stay. `connectionId: null` returns `provider`'s choice to automatic, or
 * every provider's when `provider` is omitted.
 */
export type SetSessionModelAccountChoiceRequest = {
  connectionId: string | null;
  provider?: string;
};

export type SetSessionModelAccountChoiceResponse = {
  changed: boolean;
  appliedTo: "waiting_turn" | "next_turn";
  provider: string | null;
  connectionId: string | null;
  choice: "explicit" | "automatic";
};

/** The caller's own model-account preferences in an organization. */
export type ModelAccountPreferences = {
  personalFallbackOptIn: boolean;
  version: number;
};

export type UpdateModelAccountPreferencesRequest = {
  personalFallbackOptIn: boolean;
  expectedVersion?: number;
};
