import type { SubscriptionUsagePool, SubscriptionUsagePoolWindowId } from "./pool-usage";

const HOUR = 3_600_000;

/** When a weekly runout is worth telling a person about. */
export const SUBSCRIPTION_POOL_NOTICE = {
  /**
   * Hours before the runout. Long enough to slow down, move work or add an
   * account, and short enough that the pool's recent pace, not its usual week,
   * decides the forecast.
   */
  leadHours: 6,
  /** An open notice stays until the runout is this far away, so it doesn't come and go. */
  keepLeadHours: 12,
  /** A pool that is without capacity for less time than this is not worth interrupting anyone. */
  minGapHours: 2,
} as const;

export type SubscriptionPoolNoticeDecision =
  /** On course to run out, or out already: at `runsOutAt`, until `returnsAt` (null: unknown). */
  | { kind: "running_out" | "dry"; runsOutAt: number; returnsAt: number | null }
  /** Refilled, recovered, or nothing worth telling. */
  | { kind: "clear" }
  /** Only the five-hour limits hold the pool: that says nothing new about the week. */
  | { kind: "unchanged" };

type NoticePool = {
  windows: Array<{
    id: SubscriptionUsagePoolWindowId;
    remainingPercent: number | null;
    accounts: Array<{ remainingPercent: number | null; resetsAt: number | null }>;
    forecast: Pick<
      SubscriptionUsagePool["windows"][number]["forecast"],
      "kind" | "runsOutAt" | "nextResetAt" | "utilizationPercent"
    >;
  }>;
};

/** What a pool's weekly forecast, the one the Models page shows, is worth telling a person. */
export function decideSubscriptionPoolNotice(
  pool: NoticePool,
  now: number,
  /** A notice about this pool is open. */
  open: boolean,
): SubscriptionPoolNoticeDecision {
  const weekly = pool.windows.find((window) => window.id === "weekly");
  if (!weekly || weekly.remainingPercent === null) return { kind: "clear" };
  const { forecast, accounts } = weekly;
  // An account whose week ended has its allowance back, though nothing read it again yet:
  // the forecast leaves it out, but nobody can say then that the pool is running out.
  const refilled = accounts.some(
    (account) =>
      account.remainingPercent === null && account.resetsAt !== null && account.resetsAt <= now,
  );
  if (refilled || forecast.kind !== "runs_out" || forecast.runsOutAt === null) {
    return { kind: "clear" };
  }
  const returnsAt = forecast.nextResetAt;
  if (weekly.remainingPercent === 0) {
    return forecast.utilizationPercent === 100
      ? { kind: "dry", runsOutAt: forecast.runsOutAt, returnsAt }
      : { kind: "unchanged" };
  }
  const lead = open ? SUBSCRIPTION_POOL_NOTICE.keepLeadHours : SUBSCRIPTION_POOL_NOTICE.leadHours;
  const near = forecast.runsOutAt - now <= lead * HOUR;
  const lasting =
    returnsAt === null ||
    // Capacity that returns from a five-hour limit is that limit's business.
    (accounts.some((account) => account.resetsAt === returnsAt) &&
      (open || returnsAt - forecast.runsOutAt >= SUBSCRIPTION_POOL_NOTICE.minGapHours * HOUR));
  return near && lasting
    ? { kind: "running_out", runsOutAt: forecast.runsOutAt, returnsAt }
    : { kind: "clear" };
}

export type SubscriptionPoolPaceSample = {
  planWeight: number;
  /** The newest weekly reading. */
  usedPercent: number | null;
  resetsAt: number | null;
  /** Percentage points used over each of the last hours: `{ hours: 1, points: 2.5 }`. */
  recent: Array<{ hours: number; points: number }>;
};

/**
 * Whether a forecast could possibly run out soon enough to tell anyone, from a few
 * readings per account: the full forecast reads two weeks of them. It errs towards
 * reading: at twice the fastest recent pace, and always once little is left, because
 * the forecast may weigh the accounts by what was observed instead of by their plan.
 */
export function subscriptionPoolMayRunOutSoon(
  accounts: readonly SubscriptionPoolPaceSample[],
  now: number,
): boolean {
  const current = accounts.filter(
    (account) =>
      account.usedPercent !== null && account.resetsAt !== null && account.resetsAt > now,
  );
  if (current.length === 0) return false;
  let left = 0;
  let total = 0;
  const pace = new Map<number, number>();
  for (const account of current) {
    total += account.planWeight * 100;
    left += account.planWeight * Math.max(0, 100 - account.usedPercent!);
    for (const { hours, points } of account.recent) {
      if (hours > 0 && points > 0) {
        pace.set(hours, (pace.get(hours) ?? 0) + (account.planWeight * points) / hours);
      }
    }
  }
  return (
    left <= total * 0.2 ||
    left <= 2 * SUBSCRIPTION_POOL_NOTICE.leadHours * Math.max(0, ...pace.values())
  );
}

export type SubscriptionPoolNoticeTold = {
  state: "running_out" | "dry";
  runsOutAt: number;
  returnsAt: number | null;
};

/**
 * Whether an open notice says something the reader would act on differently now: the
 * pool ran dry, or a time moved by an hour and by a quarter of the time that was left.
 */
export function subscriptionPoolNoticeChanged(
  told: SubscriptionPoolNoticeTold,
  next: SubscriptionPoolNoticeTold,
  now: number,
): boolean {
  if (told.state !== next.state) return true;
  const moved = (before: number, after: number) =>
    Math.abs(after - before) >= Math.max(HOUR, (before - now) / 4);
  if ((told.returnsAt === null) !== (next.returnsAt === null)) return true;
  return (
    (next.state === "running_out" && moved(told.runsOutAt, next.runsOutAt)) ||
    (told.returnsAt !== null && next.returnsAt !== null && moved(told.returnsAt, next.returnsAt))
  );
}
