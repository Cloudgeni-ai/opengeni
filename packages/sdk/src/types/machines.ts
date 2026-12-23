import type { ResourceAuthorityScope } from "./enrollment";

/**
 * Where an organization machine or rig works: always in the workspace it was
 * connected from or made in (`homeWorkspaceId`), plus every shared workspace
 * of the organization (`allowedWorkspaceIds: null`) or the listed ones, and
 * members' Personal workspaces when `allowPersonalWorkspaces` is on, and every
 * workspace the organization's product manages (including ones it creates
 * later) when `allowManagedWorkspaces` is on. Older servers omit that field.
 */
export type OrganizationComputeReach = {
  homeWorkspaceId: string;
  allowedWorkspaceIds: string[] | null;
  allowPersonalWorkspaces: boolean;
  allowManagedWorkspaces?: boolean | undefined;
};

/** PUT .../machines/:enrollmentId/reach and PUT .../rigs/:rigId/reach body:
 * an organization owner or admin changes where an organization machine or rig
 * works. The ids are the organization's shared workspaces.
 * `allowManagedWorkspaces` omitted keeps the current setting. */
export type UpdateOrganizationComputeReachRequest = {
  allowedWorkspaceIds: string[] | null;
  allowPersonalWorkspaces: boolean;
  allowManagedWorkspaces?: boolean | undefined;
};

export type OrganizationComputeReachResponse = {
  reach: OrganizationComputeReach;
};

/** An organization machine or rig, wherever it works: its name and where it
 * works. Machines carry the id of their sandbox, which machine pages open by. */
export type OrganizationComputeSummary = {
  id: string;
  name: string;
  sandboxId?: string | null | undefined;
  reach: OrganizationComputeReach;
};

/** GET .../organization-machines: every organization machine, wherever it
 * works, for organization owners and admins. `complete` is always true;
 * servers before migration 1272 could list only the ones that work in the
 * requested workspace and sent false. */
export type ListOrganizationMachinesResponse = {
  machines: OrganizationComputeSummary[];
  complete: boolean;
};

/** GET .../organization-rigs: every organization sandbox environment,
 * wherever it works, for organization owners and admins. `complete` as for
 * machines. */
export type ListOrganizationRigsResponse = {
  rigs: OrganizationComputeSummary[];
  complete: boolean;
};

// ── Bring-your-own-compute: Machines dashboard + per-machine metrics (M10) ────
// Hand-written mirrors of the `@opengeni/contracts` MetricSample / MachineView /
// MachinesResponse / MachineMetricsSeriesResponse (pinned by contract-parity).
// M9 imports THESE so the dashboard UI never drifts from the API.

/** A point-in-time machine metrics sample. `gpuUtilPct`/`gpuMemBytes` are null
 *  when no GPU was present (not-reported, never a real zero); the bytes/load are
 *  numbers; `sampledAt` is an ISO-8601 instant. */
export type MetricSample = {
  cpuPct: number;
  load1: number;
  load5: number;
  load15: number;
  memUsedBytes: number;
  memTotalBytes: number;
  diskUsedBytes: number;
  diskTotalBytes: number;
  gpuUtilPct: number | null;
  gpuMemBytes: number | null;
  runQueue: number;
  sampledAt: string;
};

/** The derived dashboard state of a machine (M3 liveness + consent/display
 *  reasons + the in-flight device-flow). */
export type MachineState =
  | "online"
  | "reconnecting"
  | "offline"
  | "consent_required"
  | "display_unavailable"
  | "enrolling";

export type MachineKind =
  | "docker"
  | "modal"
  | "local"
  | "daytona"
  | "runloop"
  | "e2b"
  | "blaxel"
  | "cloudflare"
  | "vercel"
  | "selfhosted"
  | "opensandbox"
  | "compute";

export type MachineConnectionAuthority = {
  state: "not_applicable" | "unclaimed" | "active" | "expired";
  generation: number;
  supersededCount: number;
  leaseExpiresAt: string | null;
  duplicateRunnerDeniedCount: number;
  duplicateRunnerDeniedAt: string | null;
  authenticationError?: "credentials_expired" | null | undefined;
};

export type MachineRuntimeCapabilities = {
  exec: boolean;
  filesystem: boolean;
  git: boolean;
  pty: boolean;
  desktop: boolean;
  opStream: boolean;
  browserBridge: boolean;
  operationResourcePolicy: boolean;
  operationCpuQuota: boolean;
  transactionalFsWrite: boolean;
  /** The agent renews its credentials on request, so screen control turns on in place. */
  credentialRenew: boolean;
  /** The live agent's credentials carry screen-control consent; null when unknown. */
  screenControl: boolean | null;
};

/** The three macOS Privacy & Security grants desktop capture and input need. */
export type MachineMacPermissions = {
  screenRecording: boolean;
  accessibility: boolean;
  inputMonitoring: boolean;
};

export type MachineUpdateStatus =
  | "requested"
  | "accepted"
  | "waiting_for_idle"
  | "downloading"
  | "verifying"
  | "applying"
  | "restarting"
  | "succeeded"
  | "failed";

export type MachineUpdateState = {
  operationId: string;
  status: MachineUpdateStatus;
  targetVersion: string;
  expectedBinarySha256: string | null;
  errorCode: string | null;
  blockers?: Array<{ kind: string; count: number }> | undefined;
  retryable: boolean;
  rolledBack: boolean;
  requestedAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type MachineRuntime = {
  installedVersion: string | null;
  binarySha256: string | null;
  updateChannel: "stable" | "beta" | null;
  desiredVersion: string | null;
  versionState: "unknown" | "current" | "outdated" | "ahead" | "updating" | "update_failed";
  /** Required installer bootstrap when a legacy updater cannot safely replace the install. */
  updateBlockedReason?: string | null | undefined;
  capabilities: MachineRuntimeCapabilities;
  update: MachineUpdateState | null;
  /** Live macOS permissions; null off macOS or when the agent does not report them. */
  macPermissions: MachineMacPermissions | null;
};

export type UpdateMachineAgentResponse = {
  operationId: string;
  accepted: boolean;
  targetVersion: string;
};

/** POST /v1/workspaces/:ws/machines/:enrollmentId/screen-control response.
 * active: on now. pending: allowed, and turns on by itself when the machine
 * reconnects (offline), after its agent update (agent_update_required), or on
 * a retry (renewal_failed). reconnect_required: run the connect command on the
 * machine again. */
export type EnableMachineScreenControlResponse = {
  status: "active" | "pending";
  reason: "offline" | "agent_update_required" | "renewal_failed" | "reconnect_required" | null;
  message: string | null;
};

/** macOS Privacy & Security panes the agent needs for desktop capture/input. */
export type MachinePrivacySettingsPane = "screen_recording" | "accessibility" | "input_monitoring";

/** POST /v1/workspaces/:ws/machines/:enrollmentId/privacy-settings body. */
export type OpenMachinePrivacySettingsRequest = {
  pane: MachinePrivacySettingsPane;
};

/** Who can use a Connected Machine: everyone in its workspace, or one person. */
export type MachineAudience = "workspace" | "only_me";

/** POST /v1/workspaces/:ws/machines/:enrollmentId/audience/preview body.
 * `ownerSubjectId` names who owns the machine as Only me (defaults to the
 * caller; naming someone else needs workspace admin). */
export type MachineAudiencePreviewRequest = {
  audience: MachineAudience;
  ownerSubjectId?: string;
};

/** PUT /v1/workspaces/:ws/machines/:enrollmentId/audience body: apply the
 * previewed plan at the generation it was read at. */
export type ChangeMachineAudienceRequest = MachineAudiencePreviewRequest & {
  expectedGeneration: number;
};

/** What the change does to one thing on the machine. `move_off`: the chat
 * leaves the machine (its history and files stay). `keep`: the owner's chat
 * stays. `pause`: another person's schedule that runs on the machine; the new
 * owner's own schedules keep running and are not listed. `make_only_me` is no
 * longer produced. `remove_first`: the same computer is connected a second
 * time. */
export type MachineAudienceAction = "move_off" | "keep" | "make_only_me" | "pause" | "remove_first";

/** One thing an audience change affects. Another member's private chat or
 * schedule is listed without its title or owner. */
export type MachineAudienceItem = {
  kind: "chat" | "schedule" | "duplicate_connection";
  action: MachineAudienceAction;
  sessionId: string | null;
  scheduledTaskId: string | null;
  enrollmentId: string | null;
  workspaceId: string | null;
  relation: "other_member" | "owner_shared" | "owner_private" | "other_workspace" | null;
  visibility: "user_private" | "workspace_shared" | null;
  title: string | null;
  ownerSubjectId: string | null;
  /** A running turn in this chat stops for good. */
  stopsTurn: boolean;
  /** Agent commands still running in this chat that stop. */
  stopsCommands: number;
};

/** Counts of what one change does. */
export type MachineAudienceSummary = {
  keptChats: number;
  keptSharedChats: number;
  movedOffChats: number;
  /** No longer produced: always 0. */
  schedulesMadeOnlyMe: number;
  schedulesPaused: number;
  stoppedTurns: number;
  stoppedCommands: number;
  notifiedPeople: number;
};

/** POST .../audience/preview response: everything one confirmation does.
 * `ready` is false only while the same computer is also connected as a
 * separate machine. */
export type MachineAudiencePreview = {
  enrollmentId: string;
  sandboxId: string;
  machineName: string;
  currentAudience: MachineAudience;
  targetAudience: MachineAudience;
  generation: number;
  ownerSubjectId: string | null;
  summary: MachineAudienceSummary;
  items: MachineAudienceItem[];
  ready: boolean;
};

/** PUT .../audience response. The machine keeps its sandbox ID and connection. */
export type ChangeMachineAudienceResponse = {
  enrollmentId: string;
  sandboxId: string;
  previousAudience: MachineAudience;
  audience: MachineAudience;
  ownerSubjectId: string | null;
  generation: number;
  summary: MachineAudienceSummary;
  detachedSessionIds: string[];
  keptSessionIds: string[];
};

/** POST /v1/workspaces/:ws/machines/:enrollmentId/privacy-settings response. */
export type OpenMachinePrivacySettingsResponse = {
  opened: boolean;
  message: string | null;
};

export type MachineOperationPolicy = {
  memoryMaxBytes: number | null;
  memoryHighBytes: number | null;
  cpuMaxMillicores: number | null;
  revision: number;
  updatedAt: string | null;
};

export type UpdateMachineOperationPolicyRequest = {
  memoryMaxBytes: number | null;
  memoryHighBytes: number | null;
  /** Omitted preserves the current CPU limit for older/partial clients; null clears. */
  cpuMaxMillicores?: number | null;
  expectedRevision: number;
};

/** A machine as the Machines dashboard renders it (an enrolled selfhosted machine
 *  or the session's synthetic Modal group box, `isSessionGroup: true`). */
export type MachineView = {
  sandboxId: string;
  enrollmentId: string | null;
  scope: ResourceAuthorityScope;
  generation: number;
  name: string;
  kind: MachineKind;
  state: MachineState;
  active: boolean;
  isSessionGroup: boolean;
  workspaceGeneration: number | null;
  archiveGeneration: number | null;
  archiveComplete: boolean;
  os: string;
  arch: string;
  hasDisplay: boolean;
  /** Non-null only when a display exists but capture is blocked (macOS Screen
   *  Recording / TCC not granted) — the UI can surface "display: capture not
   *  granted". null == capture permitted OR headless. */
  desktopUnavailableReason?: string | null | undefined;
  allowScreenControl: boolean;
  sharedSessionCount: number;
  lastSeenAt: string | null;
  /** Secret-free single-runner authority diagnostics. */
  connectionAuthority: MachineConnectionAuthority;
  /** Exact build/update truth. Null means the runner predates runtime Hello
   * reporting or this is a managed-session group without a connected agent. */
  runtime: MachineRuntime | null;
  /** Explicit per-enrollment command memory policy. Null only for managed
   * session boxes; null limits on a real machine mean unrestricted. */
  operationPolicy: MachineOperationPolicy | null;
  metrics: MetricSample | null;
  /** Where an organization machine works; null for every other machine. */
  reach?: OrganizationComputeReach | null;
};

/** GET /v1/workspaces/:ws/machines — the dashboard list + the active-sandbox
 *  pointer (null activeSandboxId == the session's own group box is active). */
export type SessionMachineAccess = {
  sandboxId: string;
  machineName: string;
  ownerName: string | null;
  isOwner: boolean;
  queuedTurnBlocked: boolean;
  /** Results from other people's work (their workers' results and agent
   *  messages) waiting because only the machine's owner may start work on it,
   *  grouped by whose work it is. Older servers omit it. */
  waitingWork?: SessionWaitingWork[] | undefined;
  /** Messages other people sent here that wait because only the machine's
   *  owner may start work on it, grouped by sender. The owner's next message
   *  brings them to the agent; moving the chat to a machine the sender may
   *  use runs them. Older servers omit it. */
  waitingMessages?: SessionWaitingMessages[] | undefined;
  /** The next saved message is the machine owner's own and was approved for
   *  other machines, not this one, so it can't start here and no recheck
   *  helps: it runs after the chat moves to a machine it was approved for, or
   *  it is removed and sent again here. Older servers omit it. */
  queuedTurnNotApprovedHere?: boolean | undefined;
  /** Where that message may run: the owner's personal machines it was
   *  approved for. Listed only for its sender; empty for everyone else. */
  queuedTurnApprovedMachines?: SessionApprovedMachine[] | undefined;
  /** The machine is turned off in this workspace and its owner has not allowed
   *  it for this chat since. Older servers omit it. */
  turnedOffHere?: boolean | undefined;
};

export type SessionApprovedMachine = {
  sandboxId: string;
  machineName: string;
};

export type SessionWaitingMessages = {
  /** The sender's display name, when known. */
  name: string | null;
  /** The caller sent them. */
  isYou: boolean;
  messages: number;
};

export type SessionWaitingWork = {
  /** The person's display name, when known. */
  name: string | null;
  /** The waiting results come from the caller's own work. */
  isYou: boolean;
  results: number;
};

/** POST /v1/workspaces/:ws/sessions/:id/waiting-work/continue */
export type ContinueSessionWaitingWorkResponse = {
  /** How many waiting results the agent now continues with under your authority. */
  continued: number;
};

export type MachinesResponse = {
  activeSandboxId: string | null;
  activeEpoch: number;
  machines: MachineView[];
  sessionMachineAccess?: SessionMachineAccess | null | undefined;
  /**
   * False when the organization lets only its owners and admins connect new
   * machines of their own: an Only me machine, or any machine in a Personal
   * workspace. Omitted for an agent listing its own chat, and by older servers.
   */
  canConnectOwnMachine?: boolean | undefined;
};

/** GET /v1/workspaces/:ws/machines/:enrollmentId/metrics/series — the downsampled
 *  (~1/min) history the dashboard time-range reads. */
export type MachineMetricsSeriesResponse = {
  samples: MetricSample[];
};

/** POST /v1/workspaces/:ws/enrollments/:id/revoke body. */
export type RemoveEnrollmentRequest = {
  expectedUpdatedAt?: string;
  idempotencyKey?: string;
};

/** Typed removal/revocation outcome. Blocked outcomes preserve the exact
 * dependency and the action needed to make removal safe. */
export type RemoveEnrollmentResponse = {
  revoked: boolean;
  outcome: "removed" | "already_removed" | "blocked";
  enrollmentId: string;
  machineName: string | null;
  lastSeenAt: string | null;
  revokedAt: string | null;
  code:
    | "active_route"
    | "active_commands"
    | "machine_home"
    | "active_lease"
    | "recovery_pending"
    | "not_selfhosted"
    | null;
  message: string;
  action: string;
  dependentSessions: Array<{ id: string; title: string | null }>;
};

/** POST /v1/workspaces/:ws/sessions/:sessionId/active-sandbox — swap a session's
 *  active sandbox. `target` is a `MachineView.sandboxId`, or "session"/"default"
 *  to swap back to the session's own group box. */
export type SwapActiveSandboxRequest = {
  target: string;
};

/** The swap outcome (mirrors the server `FleetSwapResult`). `swapped` is true on a
 *  successful repoint OR a no-op (already there); `reason` carries the failure
 *  detail (unowned/offline target, or a lost epoch fence) when false. */
export type SwapActiveSandboxResponse = {
  swapped: boolean;
  activeSandboxId: string | null;
  activeEpoch: number;
  reason?: string;
  // Typed rejection discriminant (issue #341); present only when swapped is false.
  // Mirror of the `@opengeni/contracts` SwapActiveSandboxResponse.code enum.
  code?:
    | "stale_pointer"
    | "offline_enrollment"
    | "unsupported_backend_context"
    | "transient_establishment"
    | "home_unavailable_this_turn"
    | "workspace_root_unavailable"
    | "invalid_working_directory"
    | "concurrent_swap"
    | "personal_machine_permission_required"
    | "personal_machine_not_permitted"
    | "machine_access_required"
    | "recovery_in_progress"
    | "recovery_degraded"
    | "recovery_unrecoverable";
};
