import { z } from "zod";

// Kept apart from the notice schemas, which load with every page: only the
// usage view, the API and the SDK need the credit spend read.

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
