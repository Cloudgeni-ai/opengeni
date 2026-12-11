import type { BillingCreditNotificationKind } from "./billing-credit-notifications";

/** Notices about how credits were used open the usage view, not billing. */
export const BILLING_CREDIT_USAGE_KINDS: readonly BillingCreditNotificationKind[] = [
  "unusual_spend",
  "low_balance",
  "exhausted",
];

export function isBillingCreditUsageKind(kind: BillingCreditNotificationKind): boolean {
  return BILLING_CREDIT_USAGE_KINDS.includes(kind);
}

/**
 * The organization usage view that explains a notice: credits per day and
 * where they went. A spending spike focuses the hour before it was noticed
 * (`at`, the UTC instant to the millisecond, such as 2026-12-07T13:07:15.508Z).
 */
export function billingCreditUsagePath(
  workspaceId: string,
  notice: { kind: BillingCreditNotificationKind; createdAt?: string | null },
): string {
  const base = `/workspaces/${encodeURIComponent(workspaceId)}/organization?section=insights&view=credits`;
  if (notice.kind !== "unusual_spend" || !notice.createdAt) return base;
  const at = Date.parse(notice.createdAt);
  return Number.isFinite(at) ? `${base}&at=${new Date(at).toISOString()}` : base;
}
