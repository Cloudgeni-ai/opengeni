import type { Settings } from "../settings/schema";
import type { SandboxPlanLimit, SandboxPlanLimits } from "./plan-limits";

/** Plan tiers whose organization has not paid: Free, a young Free, no plan
 * row yet, or restricted. Their boxes get the unpaid resource ceilings and
 * egress allowlists. Paid plans, `enterprise` and `embedded` never do, nor
 * does `none` without subscription plans (sandboxPlanTierUnpaid). */
export const UNPAID_SANDBOX_PLAN_TIERS: readonly string[] = ["free", "new", "none", "restricted"];

/**
 * Whether an organization on `tier` is unpaid: its boxes get the unpaid
 * ceilings and egress allowlists, the unpaid-only plan-limit fields and the
 * fleet limits. `none` is unpaid only with subscription plans on (default:
 * on), where it is an organization not yet enrolled in Free; without them it
 * is every organization's ordinary tier.
 */
export function sandboxPlanTierUnpaid(
  tier: string | null | undefined,
  options: { subscriptionPlansEnabled?: boolean | undefined } = {},
): boolean {
  if (!tier || !UNPAID_SANDBOX_PLAN_TIERS.includes(tier)) return false;
  return tier !== "none" || options.subscriptionPlansEnabled !== false;
}

/** The plan tier whose sandbox limits a paying customer on an unpaid tier
 * gets (see sandboxPlanLimitTier). */
export const SANDBOX_PAID_HISTORY_PLAN_TIER = "pro";

/** The unpaid tiers a paying customer can be on. `restricted` is not one:
 * paid history lifts the restriction itself (resolveSandboxPlanStanding). */
const SANDBOX_PAID_HISTORY_RAISED_TIERS: readonly string[] = ["free", "new", "none"];

/**
 * The tier whose plan limits bound an organization with this standing: its
 * own tier, except that an organization on a bounded unpaid tier (Free, a
 * young Free or no plan row yet) that bought credit or had a paid
 * subscription (`paidHistory`) is a paying customer and gets the limits of a
 * paid plan (SANDBOX_PAID_HISTORY_PLAN_TIER) instead of the unpaid bounds.
 * A tier the table leaves unbounded (for example `none` without subscription
 * plans) stays unbounded, and `none` on a deployment without subscription
 * plans keeps its own limits: there it is every organization's ordinary
 * tier, not an unpaid one (sandboxPlanTierUnpaid). Its plan tier itself is
 * unchanged.
 */
export function sandboxPlanLimitTier(
  limits: SandboxPlanLimits,
  standing: { tier: string; paidHistory?: boolean | undefined },
  options: { subscriptionPlansEnabled?: boolean | undefined } = {},
): string {
  return standing.paidHistory === true &&
    SANDBOX_PAID_HISTORY_RAISED_TIERS.includes(standing.tier) &&
    sandboxPlanTierUnpaid(standing.tier, options) &&
    Object.hasOwn(limits, standing.tier)
    ? SANDBOX_PAID_HISTORY_PLAN_TIER
    : standing.tier;
}

/** The plan limits that bound an organization with this standing (see
 * sandboxPlanLimitTier). A tier absent from the table is unbounded. An
 * organization that has paid never gets the unpaid-only fields
 * (paidSandboxPlanLimit), even from a paid plan an operator gave them: lease
 * admission does not meter or check those for it, so the reaper must not
 * enforce them either. */
export function sandboxPlanLimitForStanding(
  limits: SandboxPlanLimits,
  standing: { tier: string; paidHistory?: boolean | undefined },
  options: { subscriptionPlansEnabled?: boolean | undefined } = {},
): SandboxPlanLimit {
  const tier = sandboxPlanLimitTier(limits, standing, options);
  const limit = Object.hasOwn(limits, tier) ? (limits[tier] ?? {}) : {};
  return standing.paidHistory === true ? paidSandboxPlanLimit(limit) : limit;
}

/** Plan-limit fields that bound only an organization that has not paid:
 * one that has gets none of them, whatever its plan's limits say
 * (sandboxPlanLimitForStanding). */
export const UNPAID_ONLY_SANDBOX_PLAN_LIMIT_FIELDS = [
  "runningBoxesPerPerson",
  "boxSecondsPerOrganizationPerDay",
  "boxSecondsPerPersonPerDay",
  "idleDrainAllHolders",
  "cardTrialBoxSeconds",
] as const satisfies readonly (keyof SandboxPlanLimit)[];

/** `limit` without UNPAID_ONLY_SANDBOX_PLAN_LIMIT_FIELDS. */
export function paidSandboxPlanLimit(limit: SandboxPlanLimit): SandboxPlanLimit {
  if (!UNPAID_ONLY_SANDBOX_PLAN_LIMIT_FIELDS.some((field) => limit[field] !== undefined)) {
    return limit;
  }
  const paid: SandboxPlanLimit = { ...limit };
  for (const field of UNPAID_ONLY_SANDBOX_PLAN_LIMIT_FIELDS) delete paid[field];
  return paid;
}

/** The resource class for a box of an organization on `tier`; an unknown
 * tier (null) and an organization that has paid keep the standard ceilings. */
export function sandboxResourceClassForPlanTier(
  tier: string | null | undefined,
  options: {
    paidHistory?: boolean | undefined;
    subscriptionPlansEnabled?: boolean | undefined;
  } = {},
): Settings["sandboxResourceClass"] {
  return sandboxPlanTierUnpaid(tier, options) && options.paidHistory !== true
    ? "unpaid"
    : "standard";
}

/** `settings` rebound to the resource class of the creating organization. */
export function settingsForSandboxPlanTier<
  T extends Pick<Settings, "sandboxResourceClass" | "subscriptionPlansEnabled">,
>(
  settings: T,
  tier: string | null | undefined,
  options: { paidHistory?: boolean | undefined } = {},
): T {
  const resourceClass = sandboxResourceClassForPlanTier(tier, {
    ...options,
    subscriptionPlansEnabled: settings.subscriptionPlansEnabled,
  });
  return settings.sandboxResourceClass === resourceClass
    ? settings
    : { ...settings, sandboxResourceClass: resourceClass };
}
