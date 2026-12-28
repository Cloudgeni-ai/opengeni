import { z } from "zod";
import * as primitives from "../primitives";
import { ResourceAuthorityScope } from "../access/roles";
import { defineSchema } from "../define-schema";
import { OrganizationComputeReach } from "./organization-compute";

// ── Machines dashboard + per-machine metrics (M10) ────────────
//
// The SHARED data contract M10 (backend) implements + M9 (UI) renders. THE
// orchestrator owns this shape; M9 imports these types so the dashboard never
// drifts from the API. The fields mirror the agent's MetricsSample wire shape
// (`@opengeni/agent-proto`) projected to the dashboard's JSON, plus the derived
// machine state matrix (the M3 liveness + the consent/display reasons).

/**
 * A point-in-time machine metrics sample as the dashboard reads it. `cpuPct` and
 * the load averages are 0..N doubles; the byte figures are integers; `gpuUtilPct`
 * / `gpuMemBytes` are null when no GPU was present at sample time (the wire
 * contract: absence == not-reported, NEVER a real zero). `runQueue` is the
 * runnable-count contention signal. `sampledAt` is an ISO-8601 instant.
 */
export const MetricSample = /* @__PURE__ */ defineSchema(() =>
  z.object({
    cpuPct: z.number(),
    load1: z.number(),
    load5: z.number(),
    load15: z.number(),
    memUsedBytes: z.number().int(),
    memTotalBytes: z.number().int(),
    diskUsedBytes: z.number().int(),
    diskTotalBytes: z.number().int(),
    gpuUtilPct: z.number().nullable(),
    gpuMemBytes: z.number().int().nullable(),
    runQueue: z.number(),
    sampledAt: primitives.string,
  }),
);

export type MetricSample = z.infer<typeof MetricSample>;

/** The derived dashboard state of a machine. The M3 liveness
 *  (online/reconnecting/offline) plus the enrollment-derived consent/display
 *  reasons (consent_required / display_unavailable) and the in-flight device-flow
 *  (enrolling). */
export const MachineState = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "online",
    "reconnecting",
    "offline",
    "consent_required",
    "display_unavailable",
    "enrolling",
  ]),
);

export type MachineState = z.infer<typeof MachineState>;

export const MachineKind = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "docker",
    "modal",
    "local",
    "daytona",
    "runloop",
    "e2b",
    "blaxel",
    "cloudflare",
    "vercel",
    "selfhosted",
    "opensandbox",
    "compute",
  ]),
);

export type MachineKind = z.infer<typeof MachineKind>;

/** Diagnostic projection of the single live Connected-Machine runner authority.
 * It contains no bearer or NATS subject material. `supersededCount` is derived
 * from the monotonic generation; duplicate-denial evidence records valid
 * competing processes that were prevented from receiving work. */
export const MachineConnectionAuthority = /* @__PURE__ */ defineSchema(() =>
  z.object({
    state: z.enum(["not_applicable", "unclaimed", "active", "expired"]),
    generation: primitives.nonnegativeInteger,
    supersededCount: primitives.nonnegativeInteger,
    leaseExpiresAt: primitives.nullableString,
    duplicateRunnerDeniedCount: primitives.nonnegativeInteger,
    duplicateRunnerDeniedAt: primitives.nullableString,
    authenticationError: z.literal("credentials_expired").nullable().optional(),
  }),
);

export type MachineConnectionAuthority = z.infer<typeof MachineConnectionAuthority>;

export const MachineRuntimeCapabilities = /* @__PURE__ */ defineSchema(() =>
  z.object({
    exec: primitives.boolean,
    filesystem: primitives.boolean,
    git: primitives.boolean,
    pty: primitives.boolean,
    desktop: primitives.boolean,
    opStream: primitives.boolean,
    browserBridge: primitives.boolean,
    operationResourcePolicy: primitives.boolean,
    operationCpuQuota: primitives.boolean,
    transactionalFsWrite: primitives.boolean.default(false),
    // The agent renews its credentials on request, so consent changes (screen
    // control turned on) apply in place without reconnecting.
    credentialRenew: primitives.boolean.default(false),
    // Whether the live agent's credentials carry screen-control consent, from its
    // Hello. Null when not reported since this field shipped (unknown).
    screenControl: z.boolean().nullable().default(null),
  }),
);

export type MachineRuntimeCapabilities = z.infer<typeof MachineRuntimeCapabilities>;

export const MachineUpdateStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "requested",
    "accepted",
    "waiting_for_idle",
    "downloading",
    "verifying",
    "applying",
    "restarting",
    "succeeded",
    "failed",
  ]),
);

export type MachineUpdateStatus = z.infer<typeof MachineUpdateStatus>;

export const MachineUpdateBlocker = /* @__PURE__ */ defineSchema(() =>
  z.object({
    kind: primitives.string.regex(/^[a-z][a-z0-9_]{0,63}$/),
    count: z.number().int().nonnegative().max(0xffff_ffff),
  }),
);

export type MachineUpdateBlocker = z.infer<typeof MachineUpdateBlocker>;

export const MachineUpdateState = /* @__PURE__ */ defineSchema(() =>
  z.object({
    operationId: primitives.uuid,
    status: MachineUpdateStatus,
    targetVersion: primitives.string,
    expectedBinarySha256: primitives.string.regex(/^[0-9a-f]{64}$/).nullable(),
    errorCode: primitives.nullableString,
    blockers: z.array(MachineUpdateBlocker).optional(),
    retryable: primitives.boolean,
    rolledBack: primitives.boolean,
    requestedAt: primitives.string,
    updatedAt: primitives.string,
    completedAt: primitives.nullableString,
  }),
);

export type MachineUpdateState = z.infer<typeof MachineUpdateState>;

/** The three macOS Privacy & Security grants desktop capture and input need. */
export const MachineMacPermissions = /* @__PURE__ */ defineSchema(() =>
  z.object({
    screenRecording: primitives.boolean,
    accessibility: primitives.boolean,
    inputMonitoring: primitives.boolean,
  }),
);

export type MachineMacPermissions = z.infer<typeof MachineMacPermissions>;

export const MachineRuntime = /* @__PURE__ */ defineSchema(() =>
  z.object({
    installedVersion: primitives.nullableString,
    binarySha256: primitives.string.regex(/^[0-9a-f]{64}$/).nullable(),
    updateChannel: z.enum(["stable", "beta"]).nullable(),
    desiredVersion: primitives.nullableString,
    versionState: z.enum(["unknown", "current", "outdated", "ahead", "updating", "update_failed"]),
    updateBlockedReason: z.string().nullable().optional(),
    capabilities: MachineRuntimeCapabilities,
    update: MachineUpdateState.nullable(),
    // Live macOS desktop permissions; null off macOS or when the agent does not
    // report them (unknown, not denied).
    macPermissions: MachineMacPermissions.nullable().default(null),
  }),
);

export type MachineRuntime = z.infer<typeof MachineRuntime>;

export const UpdateMachineAgentResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    operationId: primitives.uuid,
    accepted: primitives.boolean,
    targetVersion: primitives.string,
  }),
);

export type UpdateMachineAgentResponse = z.infer<typeof UpdateMachineAgentResponse>;

/** Turn screen control on for one connected machine, in place. The consent is
 * recorded on the machine's enrollment and the live agent renews its
 * credentials to carry it. active: the machine now holds screen-control
 * credentials. pending: allowed, and applies by itself when the machine next
 * connects (offline) or once its agent is updated (agent_update_required);
 * renewal_failed: retry the call; reconnect_required: the machine's connection
 * predates in-place renewal, so run the connect command on it again. */
export const EnableMachineScreenControlResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    status: z.enum(["active", "pending"]),
    reason: z
      .enum(["offline", "agent_update_required", "renewal_failed", "reconnect_required"])
      .nullable(),
    message: primitives.nullableString,
  }),
);

export type EnableMachineScreenControlResponse = z.infer<typeof EnableMachineScreenControlResponse>;

/** Who can use a Connected Machine: everyone in its workspace, or one person. */
export const MachineAudience = /* @__PURE__ */ defineSchema(() => z.enum(["workspace", "only_me"]));

export type MachineAudience = z.infer<typeof MachineAudience>;

/**
 * POST /v1/workspaces/:ws/machines/:enrollmentId/audience/preview. The plan for
 * changing who can use the machine: everything one confirmation will do.
 * `ownerSubjectId` names who owns the machine as Only me (defaults to the
 * caller; naming someone else needs workspace admin).
 */
export const MachineAudiencePreviewRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    audience: MachineAudience,
    ownerSubjectId: z.string().min(1).max(512).optional(),
  }),
);

export type MachineAudiencePreviewRequest = z.infer<typeof MachineAudiencePreviewRequest>;

/** PUT /v1/workspaces/:ws/machines/:enrollmentId/audience applies the plan.
 * `expectedGeneration` is the machine generation the preview was read at. */
export const ChangeMachineAudienceRequest = /* @__PURE__ */ defineSchema(() =>
  MachineAudiencePreviewRequest.extend({
    expectedGeneration: primitives.positiveInteger,
  }),
);

export type ChangeMachineAudienceRequest = z.infer<typeof ChangeMachineAudienceRequest>;

/**
 * What the change does to one thing on the machine. `move_off`: the chat
 * leaves the machine (its history and files stay). `keep`: the owner's chat
 * stays and keeps its audience. `pause`: another person's schedule that runs
 * on the machine; the new owner's own schedules keep running with no change
 * and are not listed. `make_only_me` is no longer produced. `remove_first`: the
 * same computer is connected a second time; remove that copy before switching.
 */
export const MachineAudienceAction = /* @__PURE__ */ defineSchema(() =>
  z.enum(["move_off", "keep", "make_only_me", "pause", "remove_first"]),
);

export type MachineAudienceAction = z.infer<typeof MachineAudienceAction>;

/**
 * One thing an audience change affects. Another member's private chat or
 * schedule is listed without its title or owner. `stopsTurn`: a running turn
 * there stops for good. `stopsCommands`: the agent's commands still running
 * there that stop.
 */
export const MachineAudienceItem = /* @__PURE__ */ defineSchema(() =>
  z.object({
    kind: z.enum(["chat", "schedule", "duplicate_connection"]),
    action: MachineAudienceAction,
    sessionId: primitives.nullableString.default(null),
    scheduledTaskId: primitives.nullableString.default(null),
    enrollmentId: primitives.nullableString.default(null),
    workspaceId: primitives.nullableString.default(null),
    relation: z
      .enum(["other_member", "owner_shared", "owner_private", "other_workspace"])
      .nullable()
      .default(null),
    visibility: z.enum(["user_private", "workspace_shared"]).nullable().default(null),
    title: primitives.nullableString.default(null),
    ownerSubjectId: primitives.nullableString.default(null),
    stopsTurn: primitives.boolean.default(false),
    stopsCommands: primitives.nonnegativeInteger.default(0),
  }),
);

export type MachineAudienceItem = z.infer<typeof MachineAudienceItem>;

/** Counts of what one change does. */
export const MachineAudienceSummary = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** The owner's chats that keep working with no change. */
    keptChats: primitives.nonnegativeInteger,
    /** The owner's shared chats that stay on the machine and stay shared. */
    keptSharedChats: primitives.nonnegativeInteger,
    movedOffChats: primitives.nonnegativeInteger,
    /** No longer produced: always 0. A schedule runs as its owner, so the new owner's schedules keep running unchanged. */
    schedulesMadeOnlyMe: primitives.nonnegativeInteger,
    schedulesPaused: primitives.nonnegativeInteger,
    stoppedTurns: primitives.nonnegativeInteger,
    stoppedCommands: primitives.nonnegativeInteger,
    /** People who get one inbox notice each. */
    notifiedPeople: primitives.nonnegativeInteger,
  }),
);

export type MachineAudienceSummary = z.infer<typeof MachineAudienceSummary>;

/** The plan. `ready` is false only while the same computer is also connected
 * as a separate machine (`remove_first`). Apply it at `generation`. */
export const MachineAudiencePreview = /* @__PURE__ */ defineSchema(() =>
  z.object({
    enrollmentId: primitives.string,
    sandboxId: primitives.string,
    machineName: primitives.string,
    currentAudience: MachineAudience,
    targetAudience: MachineAudience,
    generation: primitives.positiveInteger,
    ownerSubjectId: primitives.nullableString,
    summary: MachineAudienceSummary,
    items: z.array(MachineAudienceItem),
    ready: primitives.boolean,
  }),
);

export type MachineAudiencePreview = z.infer<typeof MachineAudiencePreview>;

/** The applied change. The machine keeps its sandbox ID and connection. */
export const ChangeMachineAudienceResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    enrollmentId: primitives.string,
    sandboxId: primitives.string,
    previousAudience: MachineAudience,
    audience: MachineAudience,
    ownerSubjectId: primitives.nullableString,
    generation: primitives.positiveInteger,
    summary: MachineAudienceSummary,
    detachedSessionIds: z.array(primitives.string),
    keptSessionIds: z.array(primitives.string),
  }),
);

export type ChangeMachineAudienceResponse = z.infer<typeof ChangeMachineAudienceResponse>;

/** macOS Privacy & Security panes the agent needs for desktop capture/input. */
export const MachinePrivacySettingsPane = /* @__PURE__ */ defineSchema(() =>
  z.enum(["screen_recording", "accessibility", "input_monitoring"]),
);

export type MachinePrivacySettingsPane = z.infer<typeof MachinePrivacySettingsPane>;

export const OpenMachinePrivacySettingsRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ pane: MachinePrivacySettingsPane }),
);

export type OpenMachinePrivacySettingsRequest = z.infer<typeof OpenMachinePrivacySettingsRequest>;

export const OpenMachinePrivacySettingsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    opened: primitives.boolean,
    message: primitives.nullableString,
  }),
);

export type OpenMachinePrivacySettingsResponse = z.infer<typeof OpenMachinePrivacySettingsResponse>;

const OperationMemoryBytes = /* @__PURE__ */ defineSchema(() =>
  primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER).nullable(),
);

const OperationCpuMillicores = /* @__PURE__ */ defineSchema(() =>
  z.number().int().positive().max(0xffff_ffff).nullable(),
);

function operationPolicyShape(
  value: {
    memoryMaxBytes: number | null;
    memoryHighBytes: number | null;
    cpuMaxMillicores?: number | null | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (
    value.memoryMaxBytes !== null &&
    value.memoryHighBytes !== null &&
    value.memoryHighBytes > value.memoryMaxBytes
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["memoryHighBytes"],
      message: "memoryHighBytes cannot exceed memoryMaxBytes",
    });
  }
}

/** Optional per-connection command resource policy. CPU is a period-independent
 * millicore ratio; runners choose a documented representable cgroup period. Null
 * values are unrestricted; revision is the optimistic concurrency fence. */
export const MachineOperationPolicy = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      memoryMaxBytes: OperationMemoryBytes,
      memoryHighBytes: OperationMemoryBytes,
      cpuMaxMillicores: OperationCpuMillicores,
      revision: primitives.nonnegativeInteger,
      updatedAt: primitives.nullableString,
    })
    .superRefine(operationPolicyShape),
);

export type MachineOperationPolicy = z.infer<typeof MachineOperationPolicy>;

export const UpdateMachineOperationPolicyRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      memoryMaxBytes: OperationMemoryBytes,
      memoryHighBytes: OperationMemoryBytes,
      cpuMaxMillicores: OperationCpuMillicores.optional(),
      expectedRevision: primitives.nonnegativeInteger,
    })
    .superRefine(operationPolicyShape),
);

export type UpdateMachineOperationPolicyRequest = z.infer<
  typeof UpdateMachineOperationPolicyRequest
>;

/**
 * A machine as the Machines dashboard renders it. The workspace's enrolled
 * selfhosted machines PLUS the session's own managed sandbox
 * (`isSessionGroup: true`). `active` marks the session's currently-active
 * routing target. `sharedSessionCount` is the lease refcount (how many sessions
 * share this whole machine). `metrics` is the latest sample, or null when none
 * has landed yet (just enrolled / offline before a first heartbeat).
 */
export const MachineView = /* @__PURE__ */ defineSchema(() =>
  z.object({
    sandboxId: primitives.string,
    enrollmentId: primitives.nullableString,
    scope: ResourceAuthorityScope.default("workspace"),
    generation: primitives.positiveInteger.default(1),
    name: primitives.string,
    kind: MachineKind,
    state: MachineState,
    active: primitives.boolean,
    isSessionGroup: primitives.boolean,
    workspaceGeneration: z.number().int().nonnegative().nullable(),
    archiveGeneration: z.number().int().nonnegative().nullable(),
    archiveComplete: primitives.boolean,
    os: primitives.string,
    arch: primitives.string,
    hasDisplay: primitives.boolean,
    // Non-null only when a display exists but capture is blocked (macOS Screen
    // Recording / TCC not granted) — the UI can surface "display: capture not granted".
    // null == capture permitted OR headless.
    desktopUnavailableReason: z.string().nullish(),
    allowScreenControl: primitives.boolean,
    sharedSessionCount: z.number().int(),
    lastSeenAt: primitives.nullableString,
    connectionAuthority: MachineConnectionAuthority,
    // Exact connected-agent build/capabilities and current update operation. Null
    // for managed/session sandboxes and pre-runtime-reporting synthetic rows.
    runtime: MachineRuntime.nullable().default(null),
    // Per-enrollment desired policy. Null for managed/session sandboxes.
    operationPolicy: MachineOperationPolicy.nullable().default(null),
    metrics: MetricSample.nullable(),
    /** Where an organization machine works; null for every other machine. */
    reach: OrganizationComputeReach.nullable().default(null),
  }),
);

export type MachineView = z.infer<typeof MachineView>;

/** Chat-visible explanation only, never authority to discover or use the machine. */
export const SessionMachineAccess = /* @__PURE__ */ defineSchema(() =>
  z.object({
    sandboxId: primitives.uuid,
    machineName: primitives.string,
    ownerName: primitives.nullableString,
    isOwner: primitives.boolean,
    queuedTurnBlocked: primitives.boolean,
    /**
     * Results from other people's work (their workers' results and agent
     * messages) waiting because only the machine's owner may start work on
     * it, grouped by whose work it is. Older servers omit it.
     */
    waitingWork: z
      .array(
        z.object({
          /** The person's display name, when known. */
          name: z.string().nullable(),
          /** The waiting results come from the caller's own work. */
          isYou: z.boolean(),
          results: z.number().int().positive(),
        }),
      )
      .optional(),
    /**
     * Messages other people sent here that wait because only the machine's
     * owner may start work on it, grouped by sender. The owner's next message
     * brings them to the agent; moving the chat to a machine the sender may
     * use runs them. Older servers omit it.
     */
    waitingMessages: z
      .array(
        z.object({
          /** The sender's display name, when known. */
          name: z.string().nullable(),
          /** The caller sent them. */
          isYou: z.boolean(),
          messages: z.number().int().positive(),
        }),
      )
      .optional(),
    /**
     * The next saved message is the machine owner's own and was approved for
     * other machines, not this one, so it can't start here and no recheck
     * helps: it runs after the chat moves to a machine it was approved for,
     * or it is removed and sent again here. Older servers omit it.
     */
    queuedTurnNotApprovedHere: z.boolean().optional(),
    /**
     * Where that message may run: the owner's personal machines it was
     * approved for. Listed only for its sender; empty for everyone else.
     */
    queuedTurnApprovedMachines: z
      .array(z.object({ sandboxId: primitives.uuid, machineName: primitives.string }))
      .optional(),
    /**
     * The machine is turned off in this workspace and its owner has not
     * allowed it for this chat since. Older servers omit it.
     */
    turnedOffHere: z.boolean().optional(),
  }),
);

export type SessionMachineAccess = z.infer<typeof SessionMachineAccess>;

/** POST /v1/workspaces/:ws/sessions/:id/waiting-work/continue */
export const ContinueSessionWaitingWorkResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** How many waiting results the agent now continues with under the caller's authority. */
    continued: z.number().int().nonnegative(),
  }),
);

export type ContinueSessionWaitingWorkResponse = z.infer<typeof ContinueSessionWaitingWorkResponse>;

/** GET /v1/workspaces/:ws/machines; active pointer fields are session-scoped. */
export const MachinesResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    activeSandboxId: primitives.nullableString,
    activeEpoch: z.number().int(),
    machines: z.array(MachineView),
    sessionMachineAccess: SessionMachineAccess.nullable().optional(),
    /**
     * False when the organization lets only its owners and admins connect
     * new machines of their own: an Only me machine, or any machine in a
     * Personal workspace. Omitted for an agent listing its own chat, and by
     * older servers.
     */
    canConnectOwnMachine: z.boolean().optional(),
  }),
);

export type MachinesResponse = z.infer<typeof MachinesResponse>;

/**
 * POST /v1/workspaces/:ws/sessions/:sessionId/active-sandbox — the user-
 * authenticated swap of a session's active sandbox (the same epoch-fenced
 * mechanic the M7 `sandbox_swap` MCP tool exposes to the agent). `target` is a
 * `MachinesResponse` machine's `sandboxId`, or "session"/"default" to swap back
 * to the session's own group box.
 */
export const SwapActiveSandboxRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    target: primitives.nonEmptyString,
  }),
);

export type SwapActiveSandboxRequest = z.infer<typeof SwapActiveSandboxRequest>;

/**
 * The swap outcome (mirrors the server `FleetSwapResult`). `swapped` is true on a
 * successful repoint OR a no-op (already pointed there); `reason` carries the
 * failure detail (unowned/offline target, or a lost epoch fence) when false.
 */
export const SwapActiveSandboxResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    swapped: primitives.boolean,
    activeSandboxId: primitives.nullableString,
    activeEpoch: z.number().int(),
    reason: z.string().optional(),
    // Typed rejection discriminant (issue #341). Present only when swapped is false,
    // so a client distinguishes a deleted/absent target from an unaddressable
    // enrollment from a backend the turn cannot establish from a lost epoch race —
    // without parsing the human reason string.
    code: z
      .enum([
        "stale_pointer",
        "offline_enrollment",
        "unsupported_backend_context",
        "transient_establishment",
        "home_unavailable_this_turn",
        "workspace_root_unavailable",
        "invalid_working_directory",
        "concurrent_swap",
        "personal_machine_permission_required",
        "personal_machine_not_permitted",
        "machine_access_required",
        "recovery_in_progress",
        "recovery_degraded",
        "recovery_unrecoverable",
      ])
      .optional(),
  }),
);

export type SwapActiveSandboxResponse = z.infer<typeof SwapActiveSandboxResponse>;

/**
 * GET /v1/workspaces/:ws/machines/:enrollmentId/metrics/series?window=1h — the
 * downsampled (~1/min) history the dashboard time-range reads.
 */
export const MachineMetricsSeriesResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    samples: z.array(MetricSample),
  }),
);

export type MachineMetricsSeriesResponse = z.infer<typeof MachineMetricsSeriesResponse>;
