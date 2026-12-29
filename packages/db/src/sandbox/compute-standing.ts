import {
  type SandboxPlanLimit,
  type SandboxPlanLimits,
  UNPAID_SANDBOX_PLAN_TIERS,
  sandboxPlanLimitForStanding,
  sandboxPlanTierUnpaid,
} from "@opengeni/config";
import { sql } from "drizzle-orm";
import {
  readCardVerificationGate,
  readCardVerificationInTransaction,
  resetCardVerificationGateCache,
  subjectVerifiedCardInTransaction,
} from "../card-verification";
import { type Database, rawRows, setSubjectRlsContext, withAccountRls } from "../database";
import {
  organizationPurchasedCreditCache,
  organizationWarmSandboxCounts,
  resolveSandboxPlanStanding,
} from "./plan-standing";

/** An organization's plan standing for one admission plus what the
 * free-compute bounds need beyond its own lease rows, read once before
 * admission (resolveSandboxComputeStanding) and reused under the lease lock. */
export type SandboxComputeStanding = {
  /** The plan tier admission applies, including a linked restriction. */
  tier: string;
  /** Bought credit or had a paid subscription: a paying customer, outside the
   * unpaid-only bounds and on the standard resource class. */
  paidHistory: boolean;
  /** The unpaid-only bounds (per person, daily box time, idle drain) apply. */
  bounded: boolean;
  /** The acting person owns or administers this organization and another
   * unpaid one that its own held or denied decision restricts. */
  linkedRestricted: boolean;
  /** The acting person owns this organization, so its boxes and box time are
   * theirs for the per-person bounds. */
  personOwnsOrganization: boolean;
  /** Running boxes in the other unpaid organizations the acting person owns. */
  personOtherRunningBoxes: number;
  /** Metered box seconds since the start of the UTC day. */
  organizationBoxSecondsToday: number;
  /** The same across the unpaid organizations the acting person owns. */
  personBoxSecondsToday: number;
  /** When the organization was created (null when unknown). */
  organizationCreatedAt: Date | null;
  /** The card verification gate is on, the organization is bounded and
   * neither it nor its acting owner (in another organization they run) has a
   * verified card, or an automatic hold asks for this organization's own card:
   * starting a box is refused. */
  cardRequired: boolean;
  /** The card is required, but its tier's `cardTrialBoxSeconds` is not used
   * yet: an agent turn may still start one box (see acquireLease). A failed
   * read leaves it false. */
  cardTrial: boolean;
  /** The card is required, its tier sets a card trial and it is used: no
   * new holder joins a box no turn holds either. */
  cardTrialSpent: boolean;
  /** No card is required only because the acting owner verified one in another
   * organization: others' work here still needs this organization's own.
   * Admission never reads it. */
  cardInherited: boolean;
};

/** Called when a standing read failed and admission fell back (fails open):
 * `organization` to the in-transaction tier only, `person` to the
 * organization's own bounds. */
export type SandboxComputeStandingFallback = (
  error: unknown,
  part: "organization" | "person" | "fleet",
) => void;

export function reportSandboxComputeStandingFallback(
  onFallback: SandboxComputeStandingFallback | undefined,
  error: unknown,
  part: "organization" | "person" | "fleet",
): void {
  if (onFallback) {
    try {
      onFallback(error, part);
    } catch {
      // Reporting never changes admission.
    }
    return;
  }
  console.warn("sandbox compute standing read failed; admission falls back", {
    part,
    error: error instanceof Error ? error.message : String(error),
  });
}

/** The most other organizations of one person the standing reads. */
const SANDBOX_STANDING_PERSON_ORGANIZATION_LIMIT = 25;

/** The most further owned organizations searched for the owner's card. */
const SANDBOX_STANDING_CARD_ORGANIZATION_LIMIT = 500;

export function sandboxDailyBoxTimeSpent(
  limit: SandboxPlanLimit,
  standing: SandboxComputeStanding,
) {
  return (
    (limit.boxSecondsPerOrganizationPerDay !== undefined &&
      standing.organizationBoxSecondsToday >= limit.boxSecondsPerOrganizationPerDay) ||
    (limit.boxSecondsPerPersonPerDay !== undefined &&
      standing.personBoxSecondsToday >= limit.boxSecondsPerPersonPerDay)
  );
}

export function sandboxDailyBoxTimeLimitSeconds(
  limit: SandboxPlanLimit,
  standing: SandboxComputeStanding | null,
): number {
  if (
    standing !== null &&
    limit.boxSecondsPerOrganizationPerDay !== undefined &&
    standing.organizationBoxSecondsToday >= limit.boxSecondsPerOrganizationPerDay
  ) {
    return limit.boxSecondsPerOrganizationPerDay;
  }
  return limit.boxSecondsPerPersonPerDay ?? limit.boxSecondsPerOrganizationPerDay ?? 0;
}

/** Metered box seconds of one organization since the start of the UTC day.
 * Needs the organization's account-only RLS context (no workspace), so every
 * workspace's meter counts. */
async function organizationBoxSecondsToday(tx: Database, accountId: string): Promise<number> {
  const [row] = await rawRows<{ seconds: string | number | null }>(
    tx,
    sql`select coalesce(sum(quantity), 0)::bigint as seconds
      from usage_events
      where account_id = ${accountId}::uuid
        and event_type = 'sandbox.warm_seconds'
        and occurred_at >= (date_trunc('day', now() at time zone 'UTC') at time zone 'UTC')`,
  );
  return Number(row?.seconds ?? 0);
}

/** Metered box seconds of one organization over its whole life (the card
 * trial budget). Needs the organization's account-only RLS context. */
async function organizationBoxSecondsTotal(tx: Database, accountId: string): Promise<number> {
  const [row] = await rawRows<{ seconds: string | number | null }>(
    tx,
    sql`select coalesce(sum(quantity), 0)::bigint as seconds
      from usage_events
      where account_id = ${accountId}::uuid
        and event_type = 'sandbox.warm_seconds'`,
  );
  return Number(row?.seconds ?? 0);
}

/** What a suspended organization is told when a cost path refuses it. */
export const ORGANIZATION_SUSPENDED_MESSAGE =
  "This organization is suspended after review, so it can't use paid resources. Add credit or contact support if you think this is a mistake.";

/** Suspension is read on every cost path; reuse it briefly per process. */
const ORGANIZATION_SUSPENSION_TTL_MS = 30_000;

const organizationSuspensionCache = new Map<string, { at: number; value: Promise<boolean> }>();

/** Forget cached suspensions (tests). */
export function resetOrganizationSuspensionCache(): void {
  organizationSuspensionCache.clear();
}

/**
 * Whether an organization is suspended: a Free or plan-less organization with
 * no paid history (never bought credit, never had a paid subscription) whose
 * own promotion decision is `denied` while promotion enforcement is on, or one
 * the acting person (`user:<id>`) owns or administers while they own or
 * administer such a suspended organization. Derived from the decision, so it
 * applies as soon as the organization is denied and clears as soon as the
 * decision is reversed or the organization pays; nothing is deleted and no
 * ledger is touched. Paid, Enterprise and host-provisioned organizations are
 * never suspended. A suspended organization's people can still sign in and buy
 * credit, which lifts it.
 */
export async function resolveOrganizationSuspension(
  db: Database,
  input: { accountId: string; subjectId?: string | null },
): Promise<boolean> {
  const subjectId = input.subjectId?.startsWith("user:") ? input.subjectId : null;
  const key = `${input.accountId}\u0000${subjectId ?? ""}`;
  const now = Date.now();
  const cached = organizationSuspensionCache.get(key);
  if (cached && now - cached.at < ORGANIZATION_SUSPENSION_TTL_MS) return await cached.value;
  if (organizationSuspensionCache.size >= SANDBOX_PERSON_STANDING_CACHE_LIMIT) {
    organizationSuspensionCache.clear();
  }
  const value = readOrganizationSuspension(db, { accountId: input.accountId, subjectId });
  organizationSuspensionCache.set(key, { at: now, value });
  value.catch(() => organizationSuspensionCache.delete(key));
  return await value;
}

async function readOrganizationSuspension(
  db: Database,
  input: { accountId: string; subjectId: string | null },
): Promise<boolean> {
  const own = await withAccountRls(db, input.accountId, (tx) =>
    resolveSandboxPlanStanding(tx, input.accountId),
  );
  if (own.suspended) return true;
  if (own.paidHistory || (own.tier !== "free" && own.tier !== "none")) return false;
  if (input.subjectId === null) return false;
  const subjectId = input.subjectId;
  const memberships = await db.transaction(async (tx) => {
    await setSubjectRlsContext(tx as unknown as Database, subjectId);
    const [row] = await rawRows<{ result: unknown }>(
      tx,
      sql`select list_self_organization_memberships(${subjectId}) as result`,
    );
    return Array.isArray(row?.result)
      ? (row.result as Array<{ organizationId?: unknown; role?: unknown; status?: unknown }>)
      : [];
  });
  const administered = memberships.filter(
    (membership) =>
      membership.status === "active" &&
      (membership.role === "owner" || membership.role === "admin") &&
      typeof membership.organizationId === "string",
  );
  if (!administered.some((membership) => membership.organizationId === input.accountId)) {
    return false;
  }
  for (const organizationId of administered
    .map((membership) => membership.organizationId as string)
    .filter((candidate) => candidate !== input.accountId)
    .sort()
    .slice(0, SANDBOX_STANDING_PERSON_ORGANIZATION_LIMIT)) {
    const other = await withAccountRls(db, organizationId, (tx) =>
      resolveSandboxPlanStanding(tx, organizationId),
    );
    if (other.suspended) return true;
  }
  return false;
}

/** Metered box seconds of one organization since the start of the UTC day
 * (maintenance callers). */
export async function readOrganizationBoxSecondsToday(
  db: Database,
  accountId: string,
): Promise<number> {
  return await withAccountRls(db, accountId, (tx) => organizationBoxSecondsToday(tx, accountId));
}

/**
 * An organization's standing for one admission (see SandboxComputeStanding):
 * its plan tier, whether it has paid, its box time today when its tier bounds
 * that and, for an acting person (`user:<id>`), the organizations they own or
 * administer. Only an unpaid-tier organization that never paid reads more than
 * its own tier: paid plans, `enterprise` and `embedded` read no ledger, no box
 * time and no person.
 *
 * The person's other organizations are read each under its own RLS context,
 * outside the admission transaction, so the cross-organization counts are a
 * snapshot: two simultaneous admissions in two organizations of one person can
 * both pass. The per-organization limits stay exact. A failed person read
 * falls back to the organization's own bounds (reported through
 * `onFallback`); a failed organization read throws, and acquireLease falls
 * back to the tier it reads under the lease lock.
 */
export async function resolveSandboxComputeStanding(
  db: Database,
  input: {
    accountId: string;
    limits: SandboxPlanLimits;
    actingSubjectId?: string | null;
    onFallback?: SandboxComputeStandingFallback | undefined;
    /** Whether this deployment has subscription plans
     * (settings.subscriptionPlansEnabled). Without them a
     * plan-less organization (`none`) is not unpaid (sandboxPlanTierUnpaid). */
    subscriptionPlansEnabled: boolean;
  },
): Promise<SandboxComputeStanding> {
  const plans = { subscriptionPlansEnabled: input.subscriptionPlansEnabled };
  const own = await withAccountRls(db, input.accountId, async (tx) => {
    const resolved = await resolveSandboxPlanStanding(tx, input.accountId, input.limits);
    // An automatic hold that asks for a card (migration 2161): without one the
    // organization is asked for it, whatever the deployment's card gate says.
    // A wallet card doesn't answer it. With a card whose number was entered the
    // hold still stands (the card or the person already cleared another
    // organization, or the person has a denied one), so it stays restricted.
    const holdNeedsCard =
      resolved.cardRequested !== null &&
      (await readCardVerificationInTransaction(tx, input.accountId))?.numberEntered !== true;
    const standing = holdNeedsCard
      ? { ...resolved, tier: resolved.cardRequested!.unrestrictedTier }
      : resolved;
    const bounded = sandboxPlanTierUnpaid(standing.tier, plans) && !standing.paidHistory;
    // A Free or plan-less organization that never paid can be restricted
    // through its acting person, whether or not its tier is unpaid: without
    // subscription plans a plan-less organization is unbounded, but the
    // promotion decisions of its people still apply.
    const restrictable = UNPAID_SANDBOX_PLAN_TIERS.includes(standing.tier) && !standing.paidHistory;
    const limit = sandboxPlanLimitForStanding(input.limits, standing, plans);
    const needsSeconds =
      bounded &&
      (limit.boxSecondsPerOrganizationPerDay !== undefined ||
        limit.boxSecondsPerPersonPerDay !== undefined);
    return {
      standing,
      holdNeedsCard,
      bounded,
      restrictable,
      seconds: needsSeconds ? await organizationBoxSecondsToday(tx, input.accountId) : 0,
      cardTrialBoxSeconds: limit.cardTrialBoxSeconds ?? 0,
    };
  });
  // Card verification gate (migration 1494): only a bounded organization,
  // only while the switch is on. A failed read fails open.
  let cardRequired = false;
  let cardTrial = false;
  let cardTrialSpent = false;
  if (own.holdNeedsCard) {
    // As for a held organization: no trial, and nothing new joins a box no
    // turn holds.
    cardRequired = true;
    cardTrialSpent = true;
  } else if (own.bounded && (await readCardVerificationGate(db))) {
    try {
      cardRequired =
        (await withAccountRls(db, input.accountId, (tx) =>
          readCardVerificationInTransaction(tx, input.accountId),
        )) === null;
    } catch (error) {
      reportSandboxComputeStandingFallback(input.onFallback, error, "organization");
    }
    // The tier's card trial: box time its agent gets before the card. A
    // failed read grants no trial (the card is still asked for).
    if (cardRequired && own.cardTrialBoxSeconds > 0) {
      try {
        const used = await withAccountRls(db, input.accountId, (tx) =>
          organizationBoxSecondsTotal(tx, input.accountId),
        );
        cardTrial = used < own.cardTrialBoxSeconds;
        cardTrialSpent = !cardTrial;
      } catch (error) {
        reportSandboxComputeStandingFallback(input.onFallback, error, "organization");
      }
    }
  }
  const result: SandboxComputeStanding = {
    tier: own.standing.tier,
    paidHistory: own.standing.paidHistory,
    bounded: own.bounded,
    linkedRestricted: false,
    personOwnsOrganization: false,
    personOtherRunningBoxes: 0,
    organizationBoxSecondsToday: own.seconds,
    personBoxSecondsToday: 0,
    organizationCreatedAt: own.standing.organizationCreatedAt,
    cardRequired,
    cardTrial,
    cardTrialSpent,
    cardInherited: false,
  };
  const subjectId = input.actingSubjectId ?? null;
  if (!own.restrictable || subjectId === null || !subjectId.startsWith("user:")) return result;
  // A restricted organization needs no person facts: it is already closed.
  if (own.standing.tier === "restricted") return result;
  let person: SandboxPersonStanding;
  try {
    person = await cachedSandboxPersonStanding(db, {
      accountId: input.accountId,
      subjectId,
      limits: input.limits,
      ...plans,
    });
  } catch (error) {
    reportSandboxComputeStandingFallback(input.onFallback, error, "person");
    return result;
  }
  result.linkedRestricted = person.linkedRestricted;
  if (person.linkedRestricted) {
    result.tier = "restricted";
    result.cardTrial = false;
    result.cardTrialSpent = false;
  }
  // Another organization of the same owner inherits the card they verified
  // for sandboxes (never for Free credit: one Free grant per card and person).
  // Not while a hold asks for a card: that takes this organization's own.
  if (
    result.cardRequired &&
    !own.holdNeedsCard &&
    person.ownsOrganization &&
    person.cardVerifiedElsewhere
  ) {
    result.cardRequired = false;
    result.cardTrial = false;
    result.cardTrialSpent = false;
    result.cardInherited = true;
  }
  result.personOwnsOrganization = person.ownsOrganization;
  result.personOtherRunningBoxes = person.otherRunningBoxes;
  result.personBoxSecondsToday =
    (person.ownsOrganization ? own.seconds : 0) + person.otherBoxSecondsToday;
  return result;
}

/**
 * Whether work of `subjectId` in this organization is refused for want of a
 * verified card with the card trial's box time really used, for a decision
 * that must rest on the current state: this process's briefly cached answers
 * are read again. An organization with trial time left answers false, also when
 * a hold asks for its card earlier. A failed read answers false or throws,
 * never true.
 */
export async function sandboxCardTrialUsedUp(
  db: Database,
  input: {
    accountId: string;
    subjectId: string | null;
    limits: SandboxPlanLimits;
    subscriptionPlansEnabled: boolean;
  },
): Promise<boolean> {
  organizationPurchasedCreditCache.delete(input.accountId);
  sandboxPersonStandingCache.delete(`${input.accountId}\u0000${input.subjectId}`);
  resetCardVerificationGateCache();
  let unread = false;
  const standing = await resolveSandboxComputeStanding(db, {
    accountId: input.accountId,
    limits: input.limits,
    actingSubjectId: input.subjectId,
    subscriptionPlansEnabled: input.subscriptionPlansEnabled,
    onFallback: () => {
      unread = true;
    },
  });
  if (unread || !standing.cardRequired || !standing.cardTrialSpent) return false;
  const trialSeconds =
    sandboxPlanLimitForStanding(input.limits, standing, {
      subscriptionPlansEnabled: input.subscriptionPlansEnabled,
    }).cardTrialBoxSeconds ?? 0;
  if (trialSeconds <= 0) return false;
  const used = await withAccountRls(db, input.accountId, (tx) =>
    organizationBoxSecondsTotal(tx, input.accountId),
  );
  return used >= trialSeconds;
}

type SandboxPersonStanding = {
  linkedRestricted: boolean;
  ownsOrganization: boolean;
  /** The person verified a card in another organization they own or
   * administer. */
  cardVerifiedElsewhere: boolean;
  otherRunningBoxes: number;
  otherBoxSecondsToday: number;
};

/** A person's standing is read for every admission of their requests, and a
 * terminal or file browser makes many; reuse it briefly per process. */
const SANDBOX_PERSON_STANDING_TTL_MS = 15_000;

const SANDBOX_PERSON_STANDING_CACHE_LIMIT = 2_000;

const sandboxPersonStandingCache = new Map<
  string,
  { at: number; value: Promise<SandboxPersonStanding> }
>();

/** Forget cached person standings (tests). */
export function resetSandboxPersonStandingCache(): void {
  sandboxPersonStandingCache.clear();
  organizationPurchasedCreditCache.clear();
}

async function cachedSandboxPersonStanding(
  db: Database,
  input: {
    accountId: string;
    subjectId: string;
    limits: SandboxPlanLimits;
    subscriptionPlansEnabled: boolean;
  },
): Promise<SandboxPersonStanding> {
  const key = `${input.accountId}\u0000${input.subjectId}`;
  const now = Date.now();
  const cached = sandboxPersonStandingCache.get(key);
  if (cached && now - cached.at < SANDBOX_PERSON_STANDING_TTL_MS) return await cached.value;
  if (sandboxPersonStandingCache.size >= SANDBOX_PERSON_STANDING_CACHE_LIMIT) {
    sandboxPersonStandingCache.clear();
  }
  const value = readSandboxPersonStanding(db, input);
  sandboxPersonStandingCache.set(key, { at: now, value });
  value.catch(() => sandboxPersonStandingCache.delete(key));
  return await value;
}

/**
 * The acting person's other organizations. A restriction follows them from
 * any organization they own or administer into this one, when they also own
 * or administer this one. Boxes and box time count toward their per-person
 * bounds only from organizations they own (the ones they created), so an
 * admin invited into a busy team organization is not bounded by their
 * teammates' work.
 */
async function readSandboxPersonStanding(
  db: Database,
  input: {
    accountId: string;
    subjectId: string;
    limits: SandboxPlanLimits;
    subscriptionPlansEnabled: boolean;
  },
): Promise<SandboxPersonStanding> {
  const subjectId = input.subjectId;
  const result: SandboxPersonStanding = {
    linkedRestricted: false,
    ownsOrganization: false,
    cardVerifiedElsewhere: false,
    otherRunningBoxes: 0,
    otherBoxSecondsToday: 0,
  };
  const cardGate = await readCardVerificationGate(db);
  const memberships = await db.transaction(async (tx) => {
    await setSubjectRlsContext(tx as unknown as Database, subjectId);
    const [row] = await rawRows<{ result: unknown }>(
      tx,
      sql`select list_self_organization_memberships(${subjectId}) as result`,
    );
    return Array.isArray(row?.result)
      ? (row.result as Array<{ organizationId?: unknown; role?: unknown; status?: unknown }>)
      : [];
  });
  const administered = memberships.filter(
    (membership) =>
      membership.status === "active" &&
      (membership.role === "owner" || membership.role === "admin") &&
      typeof membership.organizationId === "string",
  );
  const administersThis = administered.some(
    (membership) => membership.organizationId === input.accountId,
  );
  result.ownsOrganization = administered.some(
    (membership) => membership.organizationId === input.accountId && membership.role === "owner",
  );
  const others = administered
    .filter((membership) => membership.organizationId !== input.accountId)
    .sort((left, right) => String(left.organizationId).localeCompare(String(right.organizationId)))
    .slice(0, SANDBOX_STANDING_PERSON_ORGANIZATION_LIMIT);
  for (const membership of others) {
    const organizationId = membership.organizationId as string;
    const owned = membership.role === "owner";
    const other = await withAccountRls(db, organizationId, async (tx) => {
      if (
        cardGate &&
        !result.cardVerifiedElsewhere &&
        (await subjectVerifiedCardInTransaction(tx, organizationId, subjectId))
      ) {
        result.cardVerifiedElsewhere = true;
      }
      const standing = await resolveSandboxPlanStanding(tx, organizationId, input.limits);
      if (!sandboxPlanTierUnpaid(standing.tier, input) || standing.paidHistory) {
        return null;
      }
      const counts = owned
        ? await organizationWarmSandboxCounts(tx, {
            accountId: organizationId,
            subjectId: null,
            excludeLeaseId: null,
          })
        : null;
      return {
        restricted:
          standing.tier === "restricted" &&
          standing.ownDecision !== null &&
          standing.ownDecisionFollowsPerson,
        runningBoxes: counts?.runningBoxes ?? 0,
        seconds: owned ? await organizationBoxSecondsToday(tx, organizationId) : 0,
      };
    });
    if (other === null) continue;
    // Only a person who runs this organization carries another one's
    // restriction into it; a member invited into someone else's organization
    // does not restrict it.
    if (other.restricted && administersThis) result.linkedRestricted = true;
    result.otherRunningBoxes += other.runningBoxes;
    result.otherBoxSecondsToday += other.seconds;
  }
  // The card follows its owner into every organization they own, not only
  // the ones the bounded loop above read.
  if (cardGate && !result.cardVerifiedElsewhere) {
    const remaining = administered
      .filter(
        (membership) =>
          membership.organizationId !== input.accountId &&
          membership.role === "owner" &&
          !others.includes(membership),
      )
      .slice(0, SANDBOX_STANDING_CARD_ORGANIZATION_LIMIT);
    for (const membership of remaining) {
      const organizationId = membership.organizationId as string;
      if (
        await withAccountRls(db, organizationId, (tx) =>
          subjectVerifiedCardInTransaction(tx, organizationId, subjectId),
        )
      ) {
        result.cardVerifiedElsewhere = true;
        break;
      }
    }
  }
  return result;
}
