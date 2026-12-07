import { z } from "zod";

export const DEFAULT_LOW_BALANCE_THRESHOLD_MICROS = 10_000_000;

export const BillingAlertSettings = z.object({
  accountId: z.uuid(),
  lowBalanceThresholdMicros: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});
export type BillingAlertSettings = z.infer<typeof BillingAlertSettings>;
export const UpdateBillingAlertSettingsRequest = BillingAlertSettings.strict();
export type UpdateBillingAlertSettingsRequest = z.infer<typeof UpdateBillingAlertSettingsRequest>;

export const BillingCreditNotificationKind = z.enum([
  "low_balance",
  "exhausted",
  "unusual_spend",
  "topup_success",
  "topup_failed",
  "cap_reached",
]);
export type BillingCreditNotificationKind = z.infer<typeof BillingCreditNotificationKind>;
export const BILLING_CREDIT_EVENT_TYPES = [
  "billing.credits.low_balance",
  "billing.credits.exhausted",
  "billing.credits.unusual_spend",
  "billing.credits.topup_success",
  "billing.credits.topup_failed",
  "billing.credits.cap_reached",
] as const;

export const BillingCreditNotificationDetails = z
  .object({
    availableBalanceMicros: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    amountMicros: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    lowBalanceThresholdMicros: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    lastHourSpendMicros: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    baselineHourlySpendMicros: z.number().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict();
export type BillingCreditNotificationDetails = z.infer<typeof BillingCreditNotificationDetails>;

/** Organization events deliberately do not enter a workspace's event feed. */
export const BillingCreditNotification = z.object({
  id: z.uuid(),
  accountId: z.uuid(),
  kind: BillingCreditNotificationKind,
  eventType: z.enum(BILLING_CREDIT_EVENT_TYPES),
  details: BillingCreditNotificationDetails,
  createdAt: z.iso.datetime(),
  read: z.boolean(),
  action: z.object({ label: z.literal("Manage billing"), path: z.string() }),
});
export type BillingCreditNotification = z.infer<typeof BillingCreditNotification>;
export const ListBillingCreditNotificationsResponse = z.object({
  notifications: z.array(BillingCreditNotification),
});
export type ListBillingCreditNotificationsResponse = z.infer<
  typeof ListBillingCreditNotificationsResponse
>;

const DAY_MS = 86_400_000;
/** The longest window one credit spend read may cover. */
export const BILLING_CREDIT_DAILY_SPEND_MAX_DAYS = 31;
const BillingCreditSpendDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const instant = Date.parse(`${value}T00:00:00Z`);
    // PostgreSQL has no year zero.
    return (
      !value.startsWith("0000-") &&
      Number.isFinite(instant) &&
      new Date(instant).toISOString().slice(0, 10) === value
    );
  }, "Expected a UTC day in years 0001 through 9999 (YYYY-MM-DD)");
/** The first instant whose preceding hour PostgreSQL can represent. */
const EARLIEST_HOUR_END = Date.parse("0001-01-01T01:00:00Z");
const Micros = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/**
 * Credits spent per UTC day, counted like the spending notices count them:
 * every credit debit (model usage, images, video, voice, search, fees), not
 * top-ups, grants, refunds or holds. `from` and `to` are inclusive UTC days.
 * `hourEndingAt` also sums the hour that ends at that instant.
 */
export const BillingCreditDailySpendQuery = z
  .object({
    accountId: z.uuid().optional(),
    from: BillingCreditSpendDay,
    to: BillingCreditSpendDay,
    hourEndingAt: z.iso
      .datetime()
      .refine(
        (value) => Date.parse(value) >= EARLIEST_HOUR_END,
        "Expected a time in years 0001 through 9999",
      )
      .optional(),
  })
  .strict()
  .refine((value) => {
    const days = (Date.parse(value.to) - Date.parse(value.from)) / DAY_MS + 1;
    return days >= 1 && days <= BILLING_CREDIT_DAILY_SPEND_MAX_DAYS;
  }, `Expected from <= to, at most ${BILLING_CREDIT_DAILY_SPEND_MAX_DAYS} days`);
export type BillingCreditDailySpendQuery = z.infer<typeof BillingCreditDailySpendQuery>;

const BillingCreditSpendAmount = z.object({
  spendMicros: Micros,
  /** The part that is not model usage: images, video, voice, search and fees. */
  nonModelMicros: Micros,
});
export const BillingCreditDailySpend = z.object({
  accountId: z.uuid(),
  from: BillingCreditSpendDay,
  to: BillingCreditSpendDay,
  /** Days with spend, oldest first; days without any are left out. */
  days: z
    .array(BillingCreditSpendAmount.extend({ day: BillingCreditSpendDay }))
    .max(BILLING_CREDIT_DAILY_SPEND_MAX_DAYS),
  /** The hour ending at `hourEndingAt`, when asked. */
  hour: BillingCreditSpendAmount.extend({
    start: z.iso.datetime(),
    end: z.iso.datetime(),
  }).nullable(),
});
export type BillingCreditDailySpend = z.infer<typeof BillingCreditDailySpend>;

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
