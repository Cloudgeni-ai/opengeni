import type { SandboxPlanLimit, SandboxPlanLimits } from "@opengeni/config";
import { sql } from "drizzle-orm";
import { type Database, rawRows, withRlsContext } from "../database";

/** The tier of a host-provisioned organization (a configured deployment, an
 * embedding host or the SDK bootstrap); unbounded unless configured. See
 * resolveSandboxPlanTier. */
export const SANDBOX_EMBEDDED_PLAN_TIER = "embedded";

/** Tiers outside the per-workspace viewer-only limit
 * (`OPENGENI_SANDBOX_MAX_VIEWER_ONLY_BOXES_PER_WORKSPACE`) and the reaper's
 * viewer-only drains: host-provisioned organizations and the `enterprise`
 * plan, which operators assign to organizations that must not be bounded.
 * Their plan-limit table entries still apply at admission. */
export function sandboxPlanTierExemptFromViewerOnlyBounds(tier: string): boolean {
  return tier === SANDBOX_EMBEDDED_PLAN_TIER || tier === "enterprise";
}

/** The tier of a young Free self-serve organization, while the
 * `new` tier sets `organizationsYoungerThanMs`. */
export const SANDBOX_NEW_PLAN_TIER = "new";

/** managed_accounts.external_source values of self-serve organizations: a
 * person's signup and an additional organization they create. Any other
 * source is a host's. A guard test fails when a new account-creating path
 * introduces a source that is in neither this list nor its known host list. */
export const SELF_SERVE_ACCOUNT_SOURCES: readonly string[] = [
  "better-auth:user",
  "opengeni:additional-organization",
];

/**
 * The plan tier whose sandbox limits apply to an organization:
 *
 * - `embedded` for an organization a host provisioned: its external source is
 *   not a self-serve one (a configured or local deployment, an embedding
 *   host or the SDK bootstrap). Nobody self-serve can set it, unlike a
 *   workspace's external source, which never counts. Operators put any other
 *   organization that must not be bounded on the `enterprise` plan.
 * - otherwise its plan key (a paid plan only while active, trialing or past
 *   due), `none` without a plan row;
 * - `restricted` for a Free or plan-less organization whose promotion
 *   decision is `held` or `denied`, or an automatic hold that still asks for a
 *   card (`cardRequested`), while promotion enforcement is on, or
 *   whose acting person owns or administers such an organization
 *   (`linkedRestricted`), unless it bought credit (a top-up) or ever had a
 *   paid subscription;
 * - `new` for any other Free organization created less than the `new` tier's
 *   `organizationsYoungerThanMs` ago (only when `limits` is given and sets it).
 *
 * The tier is the organization's, whatever credential the caller holds
 * (browser session, API key, native token or service).
 *
 * Reads only the caller's own organization's rows under the current account
 * context.
 */
export async function resolveSandboxPlanTier(
  tx: Database,
  accountId: string,
  limits?: SandboxPlanLimits,
  options: { linkedRestricted?: boolean } = {},
): Promise<string> {
  return (await resolveSandboxPlanStanding(tx, accountId, limits, options)).tier;
}

/** An organization's plan tier plus the facts the free-compute bounds need. */
export type SandboxPlanStanding = {
  tier: string;
  /** Bought credit (a top-up) or ever had a paid subscription. Never
   * restricted or suspended. */
  paidHistory: boolean;
  /** Its own promotion decision is held or denied while enforcement is on. An
   * automatic hold that asks for a card counts as held until it is cleared. */
  ownDecision: "held" | "denied" | null;
  /** The decision is an automatic hold that the owner's verified card clears
   * (migration 2161), and `unrestrictedTier` is the tier it then has. The
   * organization is restricted meanwhile; resolveSandboxComputeStanding asks
   * for the card instead of refusing outright. */
  cardRequested: { unrestrictedTier: string } | null;
  /** Whether that decision follows the person into the other organizations
   * they own or administer. A detector hold on an additional organization
   * (the rapid or linked rule, or a signup rule) holds only that
   * organization; a denial or any reviewer's decision follows the person. */
  ownDecisionFollowsPerson: boolean;
  /** Restricted because its own decision is denied (not only held and not
   * only linked): the organization is suspended. See
   * resolveSandboxSuspension. */
  suspended: boolean;
  /** When the organization was created (null when unknown); the fleet limits
   * bound a young unpaid organization's running boxes. */
  organizationCreatedAt: Date | null;
};

/** resolveSandboxPlanTier with the facts behind it. `linkedRestricted`
 * restricts a Free or plan-less organization with no paid history because the
 * acting person owns or administers another restricted organization. */
/** Whether an organization ever bought credit is read for unpaid-tier
 * organizations on admission paths; a purchase never un-happens, so a yes is
 * kept for the process's life (bounded) and a no for a minute. */
const ORGANIZATION_PURCHASED_CREDIT_NEGATIVE_TTL_MS = 60_000;

const ORGANIZATION_PURCHASED_CREDIT_CACHE_LIMIT = 5_000;

export const organizationPurchasedCreditCache = new Map<
  string,
  { at: number; value: Promise<boolean> }
>();

/** Any positive credit top-up (a purchase, never a grant) in the ledger. Needs
 * the organization's RLS context. */
async function organizationPurchasedCredit(tx: Database, accountId: string): Promise<boolean> {
  const now = Date.now();
  const cached = organizationPurchasedCreditCache.get(accountId);
  if (cached) {
    const value = await cached.value.catch(() => null);
    if (
      value === true ||
      (value === false && now - cached.at < ORGANIZATION_PURCHASED_CREDIT_NEGATIVE_TTL_MS)
    ) {
      return value;
    }
  }
  if (organizationPurchasedCreditCache.size >= ORGANIZATION_PURCHASED_CREDIT_CACHE_LIMIT) {
    organizationPurchasedCreditCache.clear();
  }
  const value = rawRows<{ purchased: boolean }>(
    tx,
    sql`select exists (select 1 from credit_ledger_entries entry
      where entry.account_id = ${accountId}::uuid
        and entry.type = 'credit_topup'
        and entry.amount_micros > 0) as purchased`,
  ).then((rows) => rows[0]?.purchased === true);
  organizationPurchasedCreditCache.set(accountId, { at: now, value });
  value.catch(() => organizationPurchasedCreditCache.delete(accountId));
  return await value;
}

export async function resolveSandboxPlanStanding(
  tx: Database,
  accountId: string,
  limits?: SandboxPlanLimits,
  options: { linkedRestricted?: boolean } = {},
): Promise<SandboxPlanStanding> {
  const newTierAgeMs = limits
    ? (sandboxPlanLimitFor(limits, SANDBOX_NEW_PLAN_TIER).organizationsYoungerThanMs ?? 0)
    : 0;
  const [row] = await rawRows<{
    plan_key: string | null;
    status: string | null;
    decision: string | null;
    decision_actor: string | null;
    additional_organization: boolean | null;
    enforcement: boolean | null;
    hosted_account: boolean | null;
    young: boolean | null;
    stripe_subscription: boolean | null;
    created_at: Date | string | null;
  }>(
    tx,
    sql`select plan.plan_key, plan.status, decision.decision, decision.actor as decision_actor,
        exists (select 1 from managed_accounts account
          where account.id = organization.account_id
            and account.external_source = 'opengeni:additional-organization') as additional_organization,
        (select account.created_at from managed_accounts account
          where account.id = organization.account_id) as created_at,
        (select enforcement.enabled from promotion_enforcement enforcement
          where enforcement.singleton) as enforcement,
        (${newTierAgeMs}::bigint > 0 and exists (select 1 from managed_accounts account
          where account.id = organization.account_id
            and account.created_at > now() - (${newTierAgeMs}::bigint * interval '1 millisecond')
        )) as young,
        exists (select 1 from managed_accounts account
          where account.id = organization.account_id
            and account.external_source is not null
            and account.external_source not in (${sql.join(
              SELF_SERVE_ACCOUNT_SOURCES.map((source) => sql`${source}`),
              sql`, `,
            )})) as hosted_account,
        plan.stripe_subscription_id is not null as stripe_subscription
      from (select ${accountId}::uuid as account_id) organization
      left join organization_plans plan on plan.account_id = organization.account_id
      left join promotion_decisions decision on decision.account_id = organization.account_id`,
  );
  const organizationCreatedAt = row?.created_at == null ? null : new Date(row.created_at);
  if (row?.hosted_account === true) {
    return {
      tier: SANDBOX_EMBEDDED_PLAN_TIER,
      paidHistory: false,
      ownDecision: null,
      ownDecisionFollowsPerson: false,
      cardRequested: null,
      suspended: false,
      organizationCreatedAt,
    };
  }
  const planKey = row?.plan_key ?? null;
  let tier: string;
  if (planKey === null) tier = "none";
  else if (planKey === "free" || planKey === "enterprise") tier = planKey;
  else if (["active", "trialing", "past_due"].includes(row?.status ?? "")) tier = planKey;
  else tier = "free";
  // Paid history matters only for an unpaid tier; a paid, Enterprise or
  // host-provisioned organization never reads the ledger here.
  const paidHistory =
    row?.stripe_subscription === true ||
    ((tier === "free" || tier === "none") && (await organizationPurchasedCredit(tx, accountId)));
  const asksForCard =
    row?.enforcement === true &&
    row.decision === "verification_required" &&
    row.decision_actor === "service:promotion-detector";
  const ownDecision =
    row?.enforcement === true && (row?.decision === "held" || row?.decision === "denied")
      ? row.decision
      : asksForCard
        ? "held"
        : null;
  const ownDecisionFollowsPerson =
    ownDecision !== null &&
    !(
      ownDecision === "held" &&
      row?.decision_actor === "service:promotion-detector" &&
      row?.additional_organization === true
    );
  // Restricted only without paid history: a person who bought credit or paid
  // for a plan is never cut off by a review decision.
  if (
    (tier === "free" || tier === "none") &&
    !paidHistory &&
    (ownDecision !== null || options.linkedRestricted === true)
  ) {
    return {
      tier: "restricted",
      paidHistory,
      ownDecision,
      ownDecisionFollowsPerson,
      cardRequested: asksForCard
        ? {
            unrestrictedTier: tier === "free" && row.young === true ? SANDBOX_NEW_PLAN_TIER : tier,
          }
        : null,
      suspended: ownDecision === "denied",
      organizationCreatedAt,
    };
  }
  if (tier === "free" && row?.young === true) {
    return {
      tier: SANDBOX_NEW_PLAN_TIER,
      paidHistory,
      ownDecision,
      ownDecisionFollowsPerson,
      cardRequested: null,
      suspended: false,
      organizationCreatedAt,
    };
  }
  return {
    tier,
    paidHistory,
    ownDecision,
    ownDecisionFollowsPerson,
    cardRequested: null,
    suspended: false,
    organizationCreatedAt,
  };
}

export function sandboxPlanLimitFor(limits: SandboxPlanLimits, tier: string): SandboxPlanLimit {
  return Object.hasOwn(limits, tier) ? (limits[tier] ?? {}) : {};
}

/** resolveSandboxPlanTier for maintenance callers, in the RLS context of one
 * of the organization's workspaces. */
export async function resolveSandboxPlanTierInWorkspace(
  db: Database,
  input: { accountId: string; workspaceId: string; limits?: SandboxPlanLimits },
): Promise<string> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => await resolveSandboxPlanTier(scopedDb, input.accountId, input.limits),
  );
}

/** resolveSandboxPlanStanding for maintenance callers, in the RLS context of
 * one of the organization's workspaces. */
export async function resolveSandboxPlanStandingInWorkspace(
  db: Database,
  input: { accountId: string; workspaceId: string; limits?: SandboxPlanLimits },
): Promise<SandboxPlanStanding> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => await resolveSandboxPlanStanding(scopedDb, input.accountId, input.limits),
  );
}

type OrganizationWarmSandboxCounts = {
  viewerOnlyBoxes: number;
  subjectViewerOnlyBoxes: number;
  runningBoxes: number;
};

/** 1475 created the definer withheld; 1479 grants it and readiness requires
 * it. */
export async function organizationWarmSandboxCounts(
  tx: Database,
  input: { accountId: string; subjectId: string | null; excludeLeaseId: string | null },
): Promise<OrganizationWarmSandboxCounts> {
  const [row] = await rawRows<{
    viewer_only_boxes: number;
    subject_viewer_only_boxes: number;
    running_boxes: number;
  }>(
    tx,
    sql`select viewer_only_boxes, subject_viewer_only_boxes, running_boxes
      from opengeni_private.organization_warm_sandbox_counts_v1(
        ${input.accountId}::uuid, ${input.subjectId}::text, ${input.excludeLeaseId}::uuid)`,
  );
  return {
    viewerOnlyBoxes: Number(row?.viewer_only_boxes ?? 0),
    subjectViewerOnlyBoxes: Number(row?.subject_viewer_only_boxes ?? 0),
    runningBoxes: Number(row?.running_boxes ?? 0),
  };
}
