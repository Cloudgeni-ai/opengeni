import type { SandboxLeaseLiveness, SandboxRecoveryState } from "./lease-types";

// Thrown by callers that treat a fenced/superseded epoch as an error path.
export class SandboxLeaseSupersededError extends Error {
  constructor(
    public readonly sandboxGroupId: string,
    public readonly leaseEpoch: number,
    public readonly diagnostic?: {
      backend: string;
      instanceId: string | null;
      liveness: SandboxLeaseLiveness;
    },
  ) {
    super(
      `Sandbox lease superseded for group ${sandboxGroupId} (epoch ${leaseEpoch}` +
        `${diagnostic ? `, backend ${diagnostic.backend}, instance ${diagnostic.instanceId ?? "none"}, ${diagnostic.liveness}` : ""})`,
    );
    this.name = "SandboxLeaseSupersededError";
  }
}

export class SandboxLeaseTransitionError extends Error {
  readonly name = "SandboxLeaseTransitionError";

  constructor(
    public readonly sandboxGroupId: string,
    public readonly leaseEpoch: number,
    public readonly reason:
      | "capture_in_progress"
      | "rotation_in_progress"
      | "provider_recovery_in_progress"
      | "organization_sandbox_capacity",
    public readonly backend: string,
    public readonly instanceId: string | null,
    public readonly liveness: SandboxLeaseLiveness,
    /** organization_sandbox_capacity only: the plan's running-box limit. */
    public readonly organizationBoxLimit?: number,
  ) {
    super(
      `Sandbox lifecycle transition still in progress for group ${sandboxGroupId} ` +
        `(epoch ${leaseEpoch}, reason ${reason}, backend ${backend}, ` +
        `instance ${instanceId ?? "none"}, ${liveness})`,
    );
  }
}

export type SandboxViewerForceDrainReason = "balance" | "warm_cap";

export class SandboxViewerAdmissionBlockedError extends Error {
  readonly name = "SandboxViewerAdmissionBlockedError";

  constructor(
    public readonly workspaceId: string,
    public readonly sandboxGroupId: string,
    public readonly reason: SandboxViewerForceDrainReason | "viewer_idle",
  ) {
    super(
      reason === "balance"
        ? "Sandbox viewer admission is blocked because the workspace has no managed credits"
        : reason === "viewer_idle"
          ? "Sandbox viewer admission is blocked because the sandbox was stopped after its page went unused; interact with the page to resume it"
          : "Sandbox viewer admission is blocked because the workspace warm allowance is exhausted",
    );
  }
}

/**
 * A viewer would start or re-arm one more box that no turn holds, and the
 * workspace already keeps `limit` such viewer-only boxes warm. Turn-held boxes
 * never count and are never refused: this bounds compute a viewer alone keeps
 * running, not agent work.
 */
export type SandboxViewerBoxLimitScope = "workspace" | "organization" | "member";

export class SandboxViewerBoxLimitError extends Error {
  readonly name = "SandboxViewerBoxLimitError";

  constructor(
    public readonly workspaceId: string,
    public readonly sandboxGroupId: string,
    public readonly limit: number,
    public readonly scope: SandboxViewerBoxLimitScope = "workspace",
  ) {
    super(
      `Sandbox viewer admission is blocked because the ${
        scope === "member" ? "member" : scope
      } already keeps ${limit} sandboxes warm with no running task`,
    );
  }
}

/**
 * Why a sandbox was refused under the plan's compute bounds:
 *
 * - `running`: one more box would exceed the organization's running-box
 *   limit (`limit` boxes);
 * - `person_running`: the same across the acting person's limited
 *   organizations (`limit` boxes);
 * - `closed`: the tier allows no sandbox (a held or denied organization that
 *   has not paid);
 * - `daily_budget`: the organization or the acting person used today's box
 *   time (`limit` seconds), until the next UTC day;
 * - `young_running`: an unpaid organization in its first day (fleet limits)
 *   already runs `limit` boxes;
 * - `young_box_time`: an unpaid organization in its first day used the box
 *   time new organizations get (`limit` seconds);
 * - `young_turnless`: an unpaid organization in its first day that never
 *   started a turn used the box time it gets before one (`limit` seconds);
 *   only holders other than a turn are refused, and only to start a box that
 *   is not running (joining a running box works), so starting a chat works;
 * - `fleet_busy`: unpaid organizations together already run as many boxes as
 *   the fleet allows (`limit`), or the fleet is under pressure;
 * - `fleet_daily_budget`: unpaid organizations together used today's fleet
 *   box time (`limit` seconds), until the next UTC day;
 * - `card_required`: the card verification gate is on and this unpaid
 *   organization has no verified card (its own, or one its acting owner
 *   verified in another organization they run); only starting a box that is
 *   not running is refused, so joining a running box works.
 */
export type SandboxOrganizationBoxLimitReason =
  | "running"
  | "person_running"
  | "closed"
  | "daily_budget"
  | "young_running"
  | "young_box_time"
  | "young_turnless"
  | "fleet_busy"
  | "fleet_daily_budget"
  | "card_required";

/** Refusals that come from the shared capacity of every unpaid organization
 * rather than the organization's own limits. */
export const SANDBOX_FLEET_REFUSAL_REASONS: readonly SandboxOrganizationBoxLimitReason[] = [
  "fleet_busy",
  "fleet_daily_budget",
];

/** The person-facing explanation of a SandboxOrganizationBoxLimitError. */
export function sandboxOrganizationBoxLimitMessage(
  reason: SandboxOrganizationBoxLimitReason,
  limit: number,
): string {
  switch (reason) {
    case "closed":
      return "Sandboxes aren't available for this organization. Add credit or choose a paid plan to use them.";
    case "daily_budget":
      return `This organization (or you, across your organizations) has used today's ${Math.round(
        limit / 3600,
      )} sandbox hours on the Free plan. Sandboxes start again after midnight UTC; add credit or choose a paid plan to keep working now.`;
    case "person_running":
      return `You already run ${limit} sandboxes across your organizations, the most the Free plan allows; close one or wait for a task to finish`;
    case "running":
      return `Your organization already runs ${limit} sandboxes, the most its plan allows; close one or wait for a task to finish`;
    case "young_running":
      return `New organizations on the Free plan run ${limit === 1 ? "one sandbox" : `${limit} sandboxes`} at a time during their first day; close one or wait for a task to finish, or add credit to run more`;
    case "young_box_time":
      return `New organizations on the Free plan can use ${Math.round(
        limit / 3600,
      )} sandbox hours during their first day, and this one has. Sandboxes start again when it is a day old; add credit or choose a paid plan to keep working now.`;
    case "young_turnless":
      return `New organizations on the Free plan get ${Math.max(
        1,
        Math.round(limit / 60),
      )} minutes of sandbox time before their first chat. Start a chat to keep using the sandbox, or add credit or choose a paid plan.`;
    case "fleet_busy":
      return "Free sandboxes are at capacity right now. Try again in a few minutes, or add credit or choose a paid plan to start one now.";
    case "fleet_daily_budget":
      return "Free sandboxes have reached today's limit. They start again after midnight UTC; add credit or choose a paid plan to start one now.";
    case "card_required":
      return "Sandboxes on the Free plan need a verified card. Add a card to continue; you won't be charged.";
  }
}

/**
 * A sandbox refused under the plan's compute bounds (see
 * SandboxOrganizationBoxLimitReason). Raised for holders that cannot wait
 * (viewer, direct, interaction) and, for `closed` and `daily_budget`, for a
 * turn that does not already hold the box: those do not free on their own,
 * so the turn fails with this message. A turn beyond a running-box limit
 * instead parks until a slot frees.
 */
export class SandboxOrganizationBoxLimitError extends Error {
  readonly name = "SandboxOrganizationBoxLimitError";
  /** `sandbox_capacity_unpaid_busy` for the shared unpaid capacity, which
   * frees later; `sandbox_card_required` until the owner verifies a card;
   * `sandbox_compute_unavailable` for the organization's other bounds. */
  readonly code:
    | "sandbox_compute_unavailable"
    | "sandbox_capacity_unpaid_busy"
    | "sandbox_card_required";

  constructor(
    public readonly workspaceId: string,
    public readonly sandboxGroupId: string,
    public readonly limit: number,
    public readonly reason: SandboxOrganizationBoxLimitReason = "running",
    /** When the refusal lifts on its own, when known (a young organization's
     * first day ending). */
    public readonly liftsAt?: Date,
  ) {
    super(sandboxOrganizationBoxLimitMessage(reason, limit));
    this.code = SANDBOX_FLEET_REFUSAL_REASONS.includes(reason)
      ? "sandbox_capacity_unpaid_busy"
      : reason === "card_required"
        ? "sandbox_card_required"
        : "sandbox_compute_unavailable";
  }
}

export class SandboxLeaseRecoveryBlockedError extends Error {
  readonly name = "SandboxLeaseRecoveryBlockedError";

  constructor(
    public readonly sandboxGroupId: string,
    public readonly leaseEpoch: number,
    public readonly code: "restore_degraded" | "restore_unrecoverable",
    public readonly recovery: SandboxRecoveryState,
  ) {
    super(
      `Sandbox ${sandboxGroupId} recovery is ${code === "restore_degraded" ? "degraded" : "unrecoverable"} at epoch ${leaseEpoch}`,
    );
  }
}

// IMAGE IS SHARED STATE (B3): thrown when a resume resolves an image DIFFERENT from
// the one the live shared box was created with AND other holders are still on the box.
// A shared box is ONE filesystem; recreating it on a new image would yank the running
// filesystem out from under the OTHER sessions, so we refuse. The turn activity surfaces

// holder never hits this — acquireLease requests a reaper-owned durable rotation instead.
export class SandboxBackendConflictError extends Error {
  readonly name = "SandboxBackendConflictError";
  constructor(
    public readonly sandboxGroupId: string,
    public readonly actualBackend: string,
    public readonly requestedBackend: string,
  ) {
    super(
      `Sandbox group ${sandboxGroupId} still owns provider work on ${actualBackend}; cannot use ${requestedBackend} until it is cold`,
    );
  }
}

export class SandboxImageConflictError extends Error {
  constructor(
    public readonly sandboxGroupId: string,
    public readonly currentImage: string,
    public readonly requestedImage: string,
  ) {
    super(
      `Sandbox group ${sandboxGroupId} runs image ${currentImage}; this run resolves image ${requestedImage}. ` +
        `A shared box requires one image — spawn with sandbox:'new' for an isolated box or use the same sandbox environment.`,
    );
    this.name = "SandboxImageConflictError";
  }
}

// RIG IS SHARED STATE (M3): thrown when a resume resolves a rig version DIFFERENT from
// the one the live shared box was set up under AND other holders are still on the box.
// A rig bakes setup/tooling into the ONE shared filesystem; recreating it on a different
// rig would yank that filesystem out from under the other sessions, so we refuse. The
// turn activity surfaces this as an actionable error. A SOLO holder never hits this —
// acquireLease requests a reaper-owned durable rotation instead. Mirrors
// SandboxImageConflictError.
export class SandboxRigConflictError extends Error {
  constructor(
    public readonly sandboxGroupId: string,
    public readonly currentRigVersionId: string,
    public readonly requestedRigVersionId: string,
  ) {
    super(
      `Sandbox group ${sandboxGroupId} was set up for rig version ${currentRigVersionId}; this run resolves rig version ${requestedRigVersionId}. ` +
        `A shared box requires one rig — spawn with sandbox:'new' for an isolated box or bind the group's rig.`,
    );
    this.name = "SandboxRigConflictError";
  }
}
