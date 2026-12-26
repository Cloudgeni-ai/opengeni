import type { SessionEvent } from "./session-events";

/**
 * What agents may do in the app for a person, organization-wide.
 * `sessionAdminAccessAllowed`: members may give a session they started their
 * own full access (off by default; turning it off ends every session's full
 * access). `chatActionsAllowed`: in a chat a person started, the agent may do
 * what that person could do in the app's pages and settings, each change only
 * after the person confirms it in the chat (on by default).
 */
export type OrganizationAgentAdminAccess = {
  sessionAdminAccessAllowed: boolean;
  chatActionsAllowed: boolean;
  updatedAt: string | null;
};

/** Change either choice; an omitted one stays as it is. */
export type UpdateOrganizationAgentAdminAccessRequest = {
  sessionAdminAccessAllowed?: boolean;
  chatActionsAllowed?: boolean;
};

/**
 * The organization's EU-only inference setting. When on, every model call for
 * its workspaces runs on an EU route or not at all. Any member can read it;
 * owners and admins can turn it on, and only an owner or admin in the app in a
 * browser can turn it off (`canTurnOff`).
 */
export type OrganizationInferenceResidency = {
  organizationId: string;
  euOnly: boolean;
  /** 0 until the setting is first changed. */
  version: number;
  updatedAt: string | null;
  /** Whether the caller may turn EU-only off: only an owner or admin in a browser. */
  canTurnOff: boolean;
  changed?: boolean | undefined;
};

/**
 * Turn EU-only on or off. `expectedVersion` is the current `version` (a stale
 * one is `409`); `operationId` makes a retry safe. Changes answer `503` while
 * the deployment doesn't allow them yet.
 */
export type UpdateOrganizationInferenceResidencyRequest = {
  euOnly: boolean;
  expectedVersion: number;
  operationId: string;
};

/** Model-backed features besides the chat model, as reported in `ClientConfig.inferenceFeatures`. */
export type InferenceFeatureId =
  | "web_search"
  | "image_generation"
  | "video_generation"
  | "realtime_voice"
  | "voice_input"
  | "meeting_transcription"
  | "live_transcription"
  | "knowledge_embeddings"
  | "code_search";

/**
 * Why the server switched a feature off. `region_restricted`: the workspace
 * is EU-only and the feature has no EU route here ("Not supported in EU").
 */
export type FeatureUnavailableReason = "region_restricted";

/** One feature's availability for the caller's workspace. */
export type InferenceFeatureAvailability = {
  id: InferenceFeatureId;
  available: boolean;
  unavailableReason: FeatureUnavailableReason | null;
};

/**
 * An organization's privacy choices, after the deployment's limits. A product
 * that embeds Opengeni can only narrow these; `limits` says which are fixed.
 */
export type OrganizationPrivacySettings = {
  organizationId: string;
  /**
   * Whether members can connect machines of their own (Only me machines).
   * Off: only owners and admins can connect new ones; machines already
   * connected keep working. Older servers omit it: members can.
   */
  membersConnectOwnMachines?: boolean;
  /** Who sees new chats and schedules unless the person picks otherwise. */
  defaultVisibility: "private" | "workspace";
  /** Whether people have their own Personal workspace to see and work in. */
  personalWorkspaces: boolean;
  /**
   * The most each person can spend from the organization's credits in their
   * own Personal workspace each calendar month (UTC), in USD micros; null for
   * no limit. Work paid by their own model plans or keys doesn't count.
   */
  personalWorkspaceMonthlyCredits: number | null;
  /**
   * How usage that spends no Opengeni credits (own model plans or keys, or
   * models the deployment pays for where credits aren't billed) counts in a
   * Personal workspace without a budget of its own: "list_price" at list
   * price, "ignore" credits only. Older servers omit it: credits only.
   */
  personalWorkspaceUnbilledUsage?: "ignore" | "list_price";
  /** Whether admins see that other people's Only me schedules exist, and can pause them. */
  adminsSeePrivateSchedules: boolean;
  limits: {
    /** False when this deployment turns Only me off in shared workspaces. */
    onlyMeAllowed: boolean;
    /** True when new chats and schedules always start as Workspace. */
    defaultVisibilityLocked: boolean;
    /** True when admins always see that other people's Only me schedules exist. */
    adminsSeePrivateSchedulesLocked: boolean;
  };
  updatedAt: string | null;
};

export type UpdateOrganizationPrivacySettingsRequest = {
  /** Off: only owners and admins connect new machines of their own. */
  membersConnectOwnMachines?: boolean;
  defaultVisibility?: "private" | "workspace";
  adminsSeePrivateSchedules?: boolean;
  /** Off: people no longer see or start new work in their Personal workspace. */
  personalWorkspaces?: boolean;
  /** USD micros a month per person; null removes the limit. */
  personalWorkspaceMonthlyCredits?: number | null;
  /** "list_price" also counts usage that spends no credits; "ignore" counts only credits. */
  personalWorkspaceUnbilledUsage?: "ignore" | "list_price";
};

/**
 * A session's admin access as the viewer sees it. While `active`, the agent
 * in this session can do what `grantedBy` can manage across the
 * organization, checked live on every action.
 */
export type SessionAdminAccess = {
  active: boolean;
  grantedBy: { subjectId: string; name: string | null } | null;
  grantedAt: string | null;
  /** While active: when it ends by itself, or null for no time limit. */
  expiresAt: string | null;
  /** The organization allows admin access for sessions. */
  allowed: boolean;
  /**
   * The viewer may turn it on, or choose a new time limit while it is on: an
   * owner or admin, in person, on their own session.
   */
  canGrant: boolean;
  /** The viewer may turn it off, here and in the workspace. */
  canRevoke: boolean;
  /**
   * Full access in this session's own workspace only: while `active`, changes
   * there run without asking and everything that reaches further asks. It never
   * makes `active` above true. Null or absent from an API that doesn't have it.
   */
  workspaceAccess?: SessionWorkspaceAccess | null;
  /**
   * Full access the viewer gave this session that reached its time limit in the
   * last seven days, until they dismiss it or give it again.
   */
  ended?: { reach: "everywhere" | "workspace"; endedAt: string } | null;
};

/** Full access in a session's own workspace, as the viewer sees it. */
export type SessionWorkspaceAccess = {
  active: boolean;
  grantedBy: { subjectId: string; name: string | null } | null;
  grantedAt: string | null;
  /** While active: when it ends by itself, or null for no time limit. */
  expiresAt: string | null;
  /** You may give it with your yes to one waiting action (`approveWithWorkspaceAccess`). */
  withApproval?: true;
};

/**
 * How long a session's admin access lasts from now: whole hours from 1 to
 * 720, or null for no time limit. Omitted means one hour.
 */
export type GrantSessionAdminAccessRequest = {
  durationHours?: number | null;
};

/**
 * How long a session's full access in its workspace lasts from now: whole hours
 * from 1 to 720, or null for no time limit, which is also what omitting it means.
 */
export type GrantSessionWorkspaceAccessRequest = {
  durationHours?: number | null;
};

/**
 * Approve one waiting action and give the session full access in its workspace.
 * Send the same `clientEventId` again after a lost answer.
 */
export type ApproveWithWorkspaceAccessRequest = {
  approvalId: string;
  clientEventId: string;
};

/** The recorded approval, and the session's full access after it. */
export type ApproveWithWorkspaceAccessResponse = {
  event: SessionEvent;
  access: SessionAdminAccess;
};

/**
 * Your own choice for one workspace: whether sessions you start there get full
 * access in it from the start. `allowed` is the organization's setting.
 */
export type SessionAccessDefault = {
  allowed: boolean;
  workspaceAccess: boolean;
};

export type UpdateSessionAccessDefaultRequest = {
  workspaceAccess: boolean;
};
