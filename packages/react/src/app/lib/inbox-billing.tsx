import type { AccessContext, BillingCreditNotification, Workspace } from "@opengeni/sdk";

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
  blocking: boolean;
};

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
        blocking: isBlockingBillingNotice(notice),
      });
    }
  }
  return [...groups.values()];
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
            ? "Review your recent usage."
            : `${dollars(details.lastHourSpendMicros)} used in the last hour. Review your recent usage.`,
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
