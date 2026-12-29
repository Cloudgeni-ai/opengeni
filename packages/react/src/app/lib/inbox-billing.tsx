import type { AccessContext, BillingCreditNotification, Workspace } from "@opengeni/sdk";
import {
  billingCreditUsagePath,
  isBillingCreditUsageKind,
} from "@opengeni/contracts/billing-credit-usage-path";

/**
 * Billing states that stop work until the person acts: a failed top-up (the
 * payment didn't go through) and used-up credits. They sit with what needs the
 * person; every other notice is informational and sits below it.
 */
export function isBlockingBillingNotice(notice: Pick<BillingCreditNotification, "kind">): boolean {
  return notice.kind === "topup_failed" || notice.kind === "exhausted";
}

/** Repeats of one notice, shown as one row: the latest, and how many there are. */
export type BillingNoticeGroup = {
  /** The newest notice; its copy, date and id stand for the group. */
  latest: BillingCreditNotification;
  /** Every notice in the group, newest first. */
  notices: BillingCreditNotification[];
  unread: boolean;
  /** Blocking, and not since resolved by a newer notice for the same account. */
  blocking: boolean;
};

/**
 * A newer notice that shows a state is over: credits added after a failed
 * top-up or low credits; a balance (low, but above zero) after credits ran
 * out; used-up credits after low credits. Credits added don't end used-up
 * credits on their own: a charge can go to usage debt and leave the balance
 * at zero, so the server ends them once its balance check sees credits
 * again. A resolved notice is no longer current (see currentBillingNotices).
 * Mirrored by the server's dismissal (dismissBillingCreditNotification in
 * @opengeni/db): dismissing a resolving notice dismisses what it resolved, so
 * a resolved notice never returns.
 */
const RESOLVED_BY: Partial<
  Record<BillingCreditNotification["kind"], BillingCreditNotification["kind"][]>
> = {
  topup_failed: ["topup_success"],
  exhausted: ["low_balance"],
  low_balance: ["topup_success", "exhausted"],
};

const newerThan = (a: BillingCreditNotification, b: BillingCreditNotification) =>
  a.createdAt.localeCompare(b.createdAt) > 0;

const HOUR_MS = 3_600_000;

/**
 * How long an informational notice stays current. A spending spike and a
 * confirmed top-up are about a moment: they show for a day (a new spike can
 * only follow after 24 hours anyway). Low credits and a reached top-up limit
 * describe a state the person may still be in: a week, unless a newer notice
 * resolves it first. Blocking notices (a failed top-up, used-up credits) have
 * no limit: they stay until resolved or dismissed.
 */
export const BILLING_NOTICE_SHOWN_FOR_MS: Partial<
  Record<BillingCreditNotification["kind"], number>
> = {
  unusual_spend: 24 * HOUR_MS,
  topup_success: 24 * HOUR_MS,
  low_balance: 7 * 24 * HOUR_MS,
  cap_reached: 7 * 24 * HOUR_MS,
};

/** A top-up paused by a refund or dispute stays paused after a purchase; the server ends it. */
function resolversOf(
  notice: BillingCreditNotification,
): readonly BillingCreditNotification["kind"][] {
  return notice.pauseReason ? [] : (RESOLVED_BY[notice.kind] ?? []);
}

/** Whether a newer notice for the same organization shows `notice`'s state is over. */
function isResolved(
  notice: BillingCreditNotification,
  notices: BillingCreditNotification[],
): boolean {
  const resolvers = resolversOf(notice);
  return (
    resolvers.length > 0 &&
    notices.some(
      (other) =>
        other.accountId === notice.accountId &&
        resolvers.includes(other.kind) &&
        newerThan(other, notice),
    )
  );
}

/**
 * The notices still about something current: not past their time
 * (BILLING_NOTICE_SHOWN_FOR_MS) and not resolved by a newer notice. The rest
 * stop showing on their own; nothing is deleted, and email is unaffected.
 */
export function currentBillingNotices(
  notices: BillingCreditNotification[],
  now: number = Date.now(),
): BillingCreditNotification[] {
  return notices.filter((notice) => {
    const shownFor = BILLING_NOTICE_SHOWN_FOR_MS[notice.kind];
    if (shownFor !== undefined && now - Date.parse(notice.createdAt) >= shownFor) return false;
    return !isResolved(notice, notices);
  });
}

/**
 * The notices dismissing `target` dismisses, as the server applies it: every
 * notice of its organization up to and including it, of its kind or resolved
 * by it.
 */
export function billingNoticesDismissedWith(
  target: BillingCreditNotification,
  notices: BillingCreditNotification[],
): BillingCreditNotification[] {
  return notices.filter(
    (notice) =>
      notice.accountId === target.accountId &&
      (notice.kind === target.kind || resolversOf(notice).includes(target.kind)) &&
      (notice.createdAt.localeCompare(target.createdAt) || notice.id.localeCompare(target.id)) <= 0,
  );
}

/**
 * Groups an organization's notices by kind, newest group first. Dismissing a
 * group dismisses its latest notice, which the server applies to every earlier
 * notice of that kind too.
 */
export function groupBillingNotices(notices: BillingCreditNotification[]): BillingNoticeGroup[] {
  const groups = new Map<string, BillingNoticeGroup>();
  const newestFirst = [...notices].sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
  );
  for (const notice of newestFirst) {
    const key = `${notice.accountId}:${notice.kind}`;
    const group = groups.get(key);
    if (group) {
      group.notices.push(notice);
      group.unread ||= !notice.read;
    } else {
      groups.set(key, {
        latest: notice,
        notices: [notice],
        unread: !notice.read,
        blocking: isBlockingBillingNotice(notice) && !isResolved(notice, newestFirst),
      });
    }
  }
  return [...groups.values()];
}

/**
 * Whether a group sits with what needs the person: it blocks work and they can
 * act on it here (purchase prompts are shown and billing opens in a same-org
 * workspace). A blocking notice they can't act on is informational.
 */
export function billingGroupNeedsYou(
  group: BillingNoticeGroup,
  options: { showPurchasePrompts: boolean; workspaces: Pick<Workspace, "id" | "accountId">[] },
): boolean {
  return (
    group.blocking &&
    options.showPurchasePrompts &&
    billingInboxActionPath(group.latest, options.workspaces) !== null
  );
}

/** Account grants, never workspace administration, authorize billing presentation. */
export function inboxBillingAccountIds(context: AccessContext): string[] {
  return context.accountGrants
    .filter(
      (grant) =>
        grant.subjectId === context.subjectId &&
        (grant.role === "owner" || grant.role === "admin") &&
        (grant.permissions.includes("billing:read") || grant.permissions.includes("account:admin")),
    )
    .map((grant) => grant.accountId);
}

/** Accept only the exact billing destination in an accessible same-org workspace. */
export function billingInboxActionPath(
  notice: BillingCreditNotification,
  workspaces: Pick<Workspace, "id" | "accountId">[],
): string | null {
  // Older recipients may have no Personal workspace pointer. Resolve the
  // backend's generic fallback locally, never through another org's default.
  if (notice.action.path === "/billing") {
    const workspace = workspaces.find((candidate) => candidate.accountId === notice.accountId);
    return workspace ? `/workspaces/${workspace.id}/organization?section=billing` : null;
  }
  return workspaces.some(
    (workspace) =>
      workspace.accountId === notice.accountId &&
      notice.action.path === `/workspaces/${workspace.id}/organization?section=billing`,
  )
    ? notice.action.path
    : null;
}

/**
 * The usage view that explains a usage notice (a spending spike, low or used-up
 * credits), in the same workspace as its validated billing link. Null for
 * notices about payments and top-ups.
 */
export function billingInboxUsagePath(
  notice: BillingCreditNotification,
  workspaces: Pick<Workspace, "id" | "accountId">[],
): string | null {
  if (!isBillingCreditUsageKind(notice.kind)) return null;
  const billing = billingInboxActionPath(notice, workspaces);
  const workspace = billing
    ? workspaces.find(
        (candidate) =>
          candidate.accountId === notice.accountId &&
          billing === `/workspaces/${candidate.id}/organization?section=billing`,
      )
    : undefined;
  return workspace ? billingCreditUsagePath(workspace.id, notice) : null;
}

const dollars = (micros: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(micros / 1_000_000);

export function billingInboxCopy(
  notice: BillingCreditNotification,
  showPurchasePrompts = true,
): {
  title: string;
  body: string;
} {
  const details = notice.details;
  switch (notice.kind) {
    case "low_balance":
      return {
        title: "Credits are running low",
        body: `${dollars(details.availableBalanceMicros)} in general credits remains.`,
      };
    case "exhausted":
      return {
        title: "General credits are used up",
        body: "Model-specific credits may still be available.",
      };
    case "unusual_spend":
      return {
        title: "Spending is higher than usual",
        body:
          details.lastHourSpendMicros === undefined
            ? "Credits were used faster than usual."
            : `${dollars(details.lastHourSpendMicros)} used in the last hour.`,
      };
    case "topup_success":
      return {
        title: "Credits added",
        body:
          details.amountMicros === undefined
            ? "Your top-up succeeded."
            : `${dollars(details.amountMicros)} added to your credits.`,
      };
    case "topup_failed":
      if (notice.pauseReason) {
        const cause = `A payment was ${notice.pauseReason === "refund" ? "refunded" : "disputed"}.`;
        return {
          title: "Automatic top-up is off",
          body: showPurchasePrompts ? `${cause} An owner can turn it on again.` : cause,
        };
      }
      return {
        title: "Credit top-up failed",
        body: showPurchasePrompts
          ? "Review your payment method and top-up settings."
          : "No credits were added.",
      };
    case "cap_reached":
      return {
        title: "Auto top-up limit reached",
        body: showPurchasePrompts
          ? "Review your top-up limit to keep credits available."
          : "No more credits will be added automatically this month.",
      };
  }
}
