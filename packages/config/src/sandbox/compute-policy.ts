import type { Settings } from "../settings/schema";
import { type ComputeShapeSettings, sandboxSizeWarmRateFactor } from "./compute-shapes";
import { type SandboxFleetLimits, sandboxFleetLimits } from "./fleet-limits";
import { type SandboxPlanLimits, sandboxPlanLimits } from "./plan-limits";

/**
 * The compute bounds one sandbox admission applies, built once per request
 * from the deployment's settings (sandboxComputePolicy). Every field is
 * required: an omitted limit can never silently mean "no limit".
 */
export interface SandboxComputePolicy {
  /** Organization-wide limits by plan tier (OPENGENI_SANDBOX_PLAN_LIMITS_JSON). */
  readonly planLimits: SandboxPlanLimits;
  /** Whether this deployment has subscription plans. Without them a plan-less
   * organization (`none`) is not unpaid (sandboxPlanTierUnpaid). */
  readonly subscriptionPlansEnabled: boolean;
  /** Fleet-wide bounds on unpaid compute (OPENGENI_SANDBOX_FLEET_LIMITS_JSON). */
  readonly fleetLimits: SandboxFleetLimits;
  /** How many standard boxes a large compute box counts as in the
   * organization's running-box limit (sandboxSizeWarmRateFactor). Present
   * only where the large size is offered; omitted, every box counts as one. */
  readonly largeBoxFactor?: number;
}

export type SandboxComputePolicySettings = Pick<
  Settings,
  "sandboxPlanLimitsJson" | "subscriptionPlansEnabled" | "sandboxFleetLimitsJson"
>;

/** The deployment's compute policy for one sandbox admission. */
export function sandboxComputePolicy(
  settings: SandboxComputePolicySettings & ComputeShapeSettings,
): SandboxComputePolicy {
  const largeBoxFactor = sandboxSizeWarmRateFactor(settings);
  return {
    planLimits: sandboxPlanLimits(settings),
    subscriptionPlansEnabled: settings.subscriptionPlansEnabled,
    fleetLimits: sandboxFleetLimits(settings),
    ...(largeBoxFactor > 1 ? { largeBoxFactor } : {}),
  };
}

/**
 * Whether the deployment configures any compute bound: subscription plans, a
 * plan-limit table or fleet limits. Without them every organization is on the
 * plan-less tier `none`, which the default table leaves unbounded and which is
 * not unpaid, so no plan or fleet bound can apply to it.
 */
export function sandboxComputePolicyConfigured(settings: SandboxComputePolicySettings): boolean {
  return (
    settings.subscriptionPlansEnabled ||
    settings.sandboxPlanLimitsJson.trim().length > 0 ||
    settings.sandboxFleetLimitsJson.trim().length > 0
  );
}

/**
 * Why this deployment must not create a box outside a lease, or null. With
 * sandbox ownership off a turn's box is created by the agent SDK per run, with
 * no lease and therefore no admission: no plan, standing or fleet bound can
 * apply to it. Configured bounds therefore require ownership.
 */
export function unownedSandboxCreateIssue(
  settings: SandboxComputePolicySettings &
    Pick<Settings, "sandboxOwnershipEnabled" | "sandboxBackend">,
): string | null {
  if (settings.sandboxOwnershipEnabled || settings.sandboxBackend === "none") return null;
  if (!sandboxComputePolicyConfigured(settings)) return null;
  return "OPENGENI_SANDBOX_OWNERSHIP_ENABLED must be true when OPENGENI_SUBSCRIPTION_PLANS_ENABLED, OPENGENI_SANDBOX_PLAN_LIMITS_JSON or OPENGENI_SANDBOX_FLEET_LIMITS_JSON is set: without ownership a sandbox is created outside any lease, so no compute limit applies to it";
}

declare const sandboxCreateAdmissionBrand: unique symbol;

/**
 * Permission to create one provider box: issued only by lease admission
 * (acquireLease in @opengeni/db) to the holder that won the cold->warming
 * transition, after the compute policy admitted it. A provider create requires
 * one (establishSandboxSessionFromEnvelope), so no box can be created without
 * passing admission. The brand is type-only; construct it only through
 * admitSandboxCreate, which the architecture check restricts to lease
 * admission and tests.
 */
export interface SandboxCreateAdmission {
  readonly [sandboxCreateAdmissionBrand]: true;
  readonly accountId: string;
  readonly workspaceId: string;
  readonly sandboxGroupId: string;
  readonly leaseId: string;
  readonly leaseEpoch: number;
  /** Whether a compute policy bounded this admission (false only for the
   * named test-fixture opt-out). */
  readonly bounded: boolean;
}

/** Issue a SandboxCreateAdmission. Lease admission and tests only. */
export function admitSandboxCreate(admission: {
  accountId: string;
  workspaceId: string;
  sandboxGroupId: string;
  leaseId: string;
  leaseEpoch: number;
  bounded: boolean;
}): SandboxCreateAdmission {
  return Object.freeze({ ...admission }) as SandboxCreateAdmission;
}
