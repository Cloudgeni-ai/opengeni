import { errorMessage } from "@opengeni/contracts/values";
import type { Settings } from "../settings/schema";

/**
 * Organization-wide sandbox limits for one plan tier. An omitted field is
 * unbounded; 0 refuses every such box.
 *
 * - `viewerOnlyBoxesPerOrganization`: boxes kept warm by a viewer with no
 *   turn holder, across all of the organization's workspaces.
 * - `viewerOnlyBoxesPerMember`: the same, kept warm by one person's viewer.
 * - `runningBoxesPerOrganization`: every running managed box (warming, warm or
 *   draining; Connected Machines never count), including boxes agent turns
 *   hold. A new box beyond it waits for a slot instead of starting. It is one
 *   budget for every kind of holder (turn, terminal, process, browser or
 *   desktop session, viewer). 0 closes the tier: no box starts, an already
 *   running box is not kept warm for anything but an in-flight turn, and a
 *   turn that needs a new box fails with a clear message instead of waiting.
 * - `runningBoxesPerPerson`: the same count across every limited
 *   organization the acting person owns or administers (paid, Enterprise and
 *   host-provisioned organizations never count).
 * - `boxSecondsPerOrganizationPerDay` / `boxSecondsPerPersonPerDay`: metered
 *   box time since the start of the UTC day, for the organization and across
 *   the acting person's limited organizations. Beyond it no new box starts
 *   and the reaper drains running boxes no turn holds; an in-flight turn
 *   finishes.
 * - `idleDrainAllHolders`: the reaper drains a box no turn holds after the
 *   viewer idle window (OPENGENI_SANDBOX_VIEWER_IDLE_DRAIN_MS) without
 *   activity, whatever holds it (terminal, process, browser or desktop
 *   session, viewer), not only a viewer-only box.
 * - `organizationsYoungerThanMs`: only for the `new` tier, which applies to a
 *   Free self-serve organization created less than this long
 *   ago. Omitted or 0 turns the `new` tier off.
 * - `cardTrialBoxSeconds`: while the card verification gate is on, the
 *   metered box time an unpaid organization without a verified card gets for
 *   agent turns before it must add one, over its whole life (not per day).
 *   One such box runs at a time; terminals, processes, desktops and viewers
 *   still need the card to start a box. Once it is used the reaper drains
 *   boxes no turn holds. Omitted or 0: no box without a card.
 */
export type SandboxPlanLimit = {
  viewerOnlyBoxesPerOrganization?: number;
  viewerOnlyBoxesPerMember?: number;
  runningBoxesPerOrganization?: number;
  runningBoxesPerPerson?: number;
  boxSecondsPerOrganizationPerDay?: number;
  boxSecondsPerPersonPerDay?: number;
  idleDrainAllHolders?: boolean;
  organizationsYoungerThanMs?: number;
  cardTrialBoxSeconds?: number;
};

/**
 * Limits by tier. Tiers are subscription plan keys (`free`, `pro`, `max`,
 * `enterprise`, or any operator-defined key), plus `none` for an organization
 * with no plan row, `restricted` for a Free or plan-less
 * organization whose promotion decision is `held` or `denied` while promotion
 * enforcement is on (or whose acting person holds such an organization), and
 * that has neither bought credit nor an active paid plan, `new` for a Free
 * self-serve organization
 * younger than the `new` tier's `organizationsYoungerThanMs`, and `embedded`
 * for an organization a host provisioned (its own external source is not a
 * signup one). A tier absent from the table is unbounded. A Free, young Free
 * or plan-less organization that bought credit or had a paid subscription is
 * bounded by the `pro` entry instead of its own (sandboxPlanLimitTier).
 *
 * What `none` means depends on OPENGENI_SUBSCRIPTION_PLANS_ENABLED. With
 * subscription plans on, subscription maintenance enrolls every organization
 * in Free, so a plan-less organization is an unpaid one not yet enrolled and
 * is bounded like Free. Without them no organization ever gets a plan row, so
 * `none` is every organization's ordinary tier: it is not unpaid
 * (sandboxPlanTierUnpaid) and the defaults leave it unbounded
 * (DEFAULT_SANDBOX_PLAN_LIMITS_WITHOUT_SUBSCRIPTION_PLANS).
 */
export type SandboxPlanLimits = Readonly<Record<string, SandboxPlanLimit>>;

const SANDBOX_PLAN_LIMIT_COUNT_FIELDS = [
  "viewerOnlyBoxesPerOrganization",
  "viewerOnlyBoxesPerMember",
  "runningBoxesPerOrganization",
  "runningBoxesPerPerson",
  "boxSecondsPerOrganizationPerDay",
  "boxSecondsPerPersonPerDay",
  "organizationsYoungerThanMs",
  "cardTrialBoxSeconds",
] as const;

/** 12 box-hours: the daily box-time budget of an unpaid organization and person. */
const UNPAID_BOX_SECONDS_PER_DAY = 12 * 60 * 60;

/** 10 box-minutes: what an unpaid organization's agent gets before a card is
 * required, while the card verification gate is on. */
const UNPAID_CARD_TRIAL_BOX_SECONDS = 10 * 60;

/** The running, per-person, daily, idle and card-trial bounds every unpaid
 * tier shares. */
const UNPAID_SANDBOX_BOUNDS = {
  runningBoxesPerOrganization: 2,
  runningBoxesPerPerson: 2,
  boxSecondsPerOrganizationPerDay: UNPAID_BOX_SECONDS_PER_DAY,
  boxSecondsPerPersonPerDay: UNPAID_BOX_SECONDS_PER_DAY,
  idleDrainAllHolders: true,
  cardTrialBoxSeconds: UNPAID_CARD_TRIAL_BOX_SECONDS,
} as const satisfies SandboxPlanLimit;

export const DEFAULT_SANDBOX_PLAN_LIMITS: SandboxPlanLimits = {
  free: {
    viewerOnlyBoxesPerOrganization: 2,
    viewerOnlyBoxesPerMember: 1,
    ...UNPAID_SANDBOX_BOUNDS,
  },
  // A Free self-serve organization in its first three days.
  new: {
    organizationsYoungerThanMs: 3 * 24 * 60 * 60 * 1000,
    viewerOnlyBoxesPerOrganization: 1,
    viewerOnlyBoxesPerMember: 1,
    ...UNPAID_SANDBOX_BOUNDS,
  },
  // Held or denied, with no bought credit and no paid plan: no sandbox of
  // any kind.
  restricted: {
    viewerOnlyBoxesPerOrganization: 0,
    viewerOnlyBoxesPerMember: 0,
    runningBoxesPerOrganization: 0,
    runningBoxesPerPerson: 0,
    boxSecondsPerOrganizationPerDay: 0,
    boxSecondsPerPersonPerDay: 0,
    idleDrainAllHolders: true,
  },
  // No plan row yet, with subscription plans on. A new self-serve
  // organization has none until subscription maintenance enrolls it in Free
  // (and one with an unexpired credit period but no plan row is not
  // enrolled), so `none` is bounded like Free rather than closed: closing it
  // would refuse a brand-new person's first sandbox. Without subscription
  // plans this entry is absent (see SandboxPlanLimits).
  none: {
    viewerOnlyBoxesPerOrganization: 1,
    viewerOnlyBoxesPerMember: 1,
    ...UNPAID_SANDBOX_BOUNDS,
  },
  // Also an unpaid-tier organization that has paid (sandboxPlanLimitTier).
  pro: {
    viewerOnlyBoxesPerOrganization: 10,
    viewerOnlyBoxesPerMember: 3,
    runningBoxesPerOrganization: 20,
  },
  max: {
    viewerOnlyBoxesPerOrganization: 30,
    viewerOnlyBoxesPerMember: 5,
    runningBoxesPerOrganization: 50,
  },
  // An organization a host provisioned (a configured deployment, an
  // embedding host or the SDK bootstrap): unbounded unless an operator sets
  // limits.
  embedded: {},
};

/** The defaults on a deployment without subscription plans: no organization
 * has a plan row, so `none` is every organization's tier and is unbounded. */
export const DEFAULT_SANDBOX_PLAN_LIMITS_WITHOUT_SUBSCRIPTION_PLANS: SandboxPlanLimits =
  Object.fromEntries(
    Object.entries(DEFAULT_SANDBOX_PLAN_LIMITS).filter(([tier]) => tier !== "none"),
  );

/** Parse OPENGENI_SANDBOX_PLAN_LIMITS_JSON; blank keeps the defaults for
 * whether subscription plans are on (default: on). */
export function parseSandboxPlanLimitsJson(
  raw: string,
  options: { subscriptionPlansEnabled?: boolean } = {},
): SandboxPlanLimits {
  if (!raw.trim()) {
    return options.subscriptionPlansEnabled === false
      ? DEFAULT_SANDBOX_PLAN_LIMITS_WITHOUT_SUBSCRIPTION_PLANS
      : DEFAULT_SANDBOX_PLAN_LIMITS;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `OPENGENI_SANDBOX_PLAN_LIMITS_JSON must be valid JSON: ${errorMessage(error)}`,
      {
        cause: error,
      },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("OPENGENI_SANDBOX_PLAN_LIMITS_JSON must be a JSON object keyed by plan tier");
  }
  const out: Record<string, SandboxPlanLimit> = {};
  for (const [tier, value] of Object.entries(parsed)) {
    if (!tier.trim()) {
      throw new Error("OPENGENI_SANDBOX_PLAN_LIMITS_JSON contains an empty plan tier");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`OPENGENI_SANDBOX_PLAN_LIMITS_JSON tier ${tier} must be an object`);
    }
    const limit: SandboxPlanLimit = {};
    for (const [field, amount] of Object.entries(value)) {
      if (field === "idleDrainAllHolders") {
        if (amount === null) continue;
        if (typeof amount !== "boolean") {
          throw new Error(
            `OPENGENI_SANDBOX_PLAN_LIMITS_JSON ${tier}.${field} must be a boolean or null`,
          );
        }
        limit.idleDrainAllHolders = amount;
        continue;
      }
      if (!(SANDBOX_PLAN_LIMIT_COUNT_FIELDS as readonly string[]).includes(field)) {
        throw new Error(
          `OPENGENI_SANDBOX_PLAN_LIMITS_JSON tier ${tier} has unknown field ${field}`,
        );
      }
      if (amount === null) continue;
      if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0) {
        throw new Error(
          `OPENGENI_SANDBOX_PLAN_LIMITS_JSON ${tier}.${field} must be a non-negative integer or null`,
        );
      }
      limit[field as (typeof SANDBOX_PLAN_LIMIT_COUNT_FIELDS)[number]] = amount;
    }
    out[tier] = limit;
  }
  return out;
}

export function sandboxPlanLimits(
  settings: Pick<Settings, "sandboxPlanLimitsJson" | "subscriptionPlansEnabled">,
): SandboxPlanLimits {
  return parseSandboxPlanLimitsJson(settings.sandboxPlanLimitsJson, {
    subscriptionPlansEnabled: settings.subscriptionPlansEnabled,
  });
}
