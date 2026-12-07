import type { AccessContext, BillingCreditNotification, Workspace } from "@opengeni/sdk";
import {
  billingCreditUsagePath,
  isBillingCreditUsageKind,
} from "@opengeni/contracts/billing-credit-notifications";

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
