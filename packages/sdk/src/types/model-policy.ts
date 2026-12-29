import type { ReasoningEffort } from "./models";
import type { RealtimeVoiceSettings, SessionRealtimeModel } from "./realtime";

/**
 * The workspace's hard model/provider allowlist. `null` means unrestricted for
 * that dimension; an empty array is an explicit total block. A model runs only
 * when both this list and `organization` allow it.
 */
export type WorkspaceModelAccessPolicy = {
  allowedProviders: string[] | null;
  allowedModels: string[] | null;
  /**
   * Whether a listed model also allows its newer versions on the same route
   * (`newerVersionOf` on catalog models). Absent from older servers; treat as
   * false.
   */
  includeNewerModels?: boolean | undefined;
  /**
   * Where the policy comes from: the workspace's own, the organization's
   * default it follows, or no restriction. Absent from older servers.
   */
  source?: "workspace" | "organization" | "none" | undefined;
  /**
   * The organization's list: what the workspace uses without its own policy,
   * and a ceiling its own policy can only narrow.
   */
  organization?: {
    allowedProviders: string[] | null;
    allowedModels: string[] | null;
    includeNewerModels?: boolean | undefined;
  } | null;
  /**
   * The workspace's credit switch (its `allowCreditModels` setting). False
   * blocks every model billed in Opengeni credits, including ones added later,
   * whichever allowlist applies. Absent from older servers; treat as true.
   */
  allowCreditModels?: boolean | undefined;
  /**
   * Whether this deployment bills Opengeni credits. When false nothing spends
   * credits, so the switch blocks nothing. Absent from older servers.
   */
  creditBilling?: boolean | undefined;
};

/**
 * Model defaults every workspace in an organization follows until it sets its
 * own (`GET/PATCH /v1/organizations/:id/model-defaults`, owners and admins).
 * The allowlists are the exception: a ceiling every workspace stays within,
 * which a workspace's own allowlist can only narrow.
 */
export type OrganizationModelDefaults = {
  sessionDefaults: { model: string; reasoningEffort: ReasoningEffort } | null;
  allowedProviders: string[] | null;
  allowedModels: string[] | null;
  /**
   * Whether a listed model also allows its newer versions on the same route.
   * Absent from older servers; treat as false.
   */
  includeNewerModels?: boolean | undefined;
  modelCompactionThresholds: Record<string, number>;
  /** Voice settings by realtime model id, for workspaces without their own. */
  realtimeVoice: Record<string, RealtimeVoiceSettings>;
  /**
   * The voice model new voice conversations start with in workspaces without
   * their own choice, until the person picks one; null leaves it automatic.
   */
  realtimeDefaultModel: string | null;
  /**
   * Whether model pickers show only the newest version of each model for
   * people who haven't chosen for themselves. Absent from older servers;
   * treat as false.
   */
  newestModelVersionsOnly?: boolean | undefined;
  updatedAt: string | null;
};

/**
 * Field-by-field update; compaction and voice settings merge by model id and
 * null resets one model. `realtimeDefaultModel: null` makes the voice model
 * automatic again.
 */
export type UpdateOrganizationModelDefaultsRequest = {
  sessionDefaults?: { model: string; reasoningEffort: ReasoningEffort } | null | undefined;
  modelPolicy?:
    | {
        allowedProviders?: string[] | null | undefined;
        allowedModels?: string[] | null;
        /** Omitted keeps the saved choice. */
        includeNewerModels?: boolean | undefined;
      }
    | null
    | undefined;
  modelCompactionThresholds?: Record<string, number | null> | undefined;
  realtimeVoice?: Record<string, RealtimeVoiceSettings | null> | undefined;
  realtimeDefaultModel?: SessionRealtimeModel | null | undefined;
  /** The pickers' default for people who haven't chosen for themselves. */
  newestModelVersionsOnly?: boolean | undefined;
};

/** Full replacement body for `PUT /v1/workspaces/:id/model-policy`. */
export type UpdateWorkspaceModelAccessPolicyRequest = {
  allowedProviders?: string[] | null | undefined;
  allowedModels?: string[] | null | undefined;
  /**
   * True: a listed model also allows its newer versions on the same route.
   * Omitted keeps the saved choice.
   */
  includeNewerModels?: boolean | undefined;
};
