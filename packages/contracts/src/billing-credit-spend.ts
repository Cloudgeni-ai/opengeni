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

/**
 * Where credits went, by the origin of the chat that spent them:
 * `interactive` a person chatting (web, Slack, voice), `schedule` scheduled
 * tasks, automations and event triggers, `app` API keys, embedded products,
 * MCP clients and apps (sites), `other` anything else (system work, spend
 * without a chat). A worker (a chat another chat started) counts toward the
 * source of the chat at the top of its tree. The source is how the work
 * entered, not how it was paid: it is not Billing's API usage (a schedule
 * created through the API is `schedule` here), nor Insights' per-turn source.
 */
export const BILLING_CREDIT_SPEND_SOURCES = ["interactive", "schedule", "app", "other"] as const;
export const BillingCreditSpendSource = z.enum(BILLING_CREDIT_SPEND_SOURCES);
export type BillingCreditSpendSource = z.infer<typeof BillingCreditSpendSource>;

/** One source's share of a day or hour; sources without spend are left out. */
export const BillingCreditSourceSpend = z.object({
  source: BillingCreditSpendSource,
  spendMicros: Micros,
  /** The part spent by workers, chats another chat started. */
  workerMicros: Micros,
});
export type BillingCreditSourceSpend = z.infer<typeof BillingCreditSourceSpend>;

const BillingCreditSpendTotals = BillingCreditSpendAmount.extend({
  /**
   * The same spend by source, in BILLING_CREDIT_SPEND_SOURCES order; amounts
   * add up to `spendMicros`. Absent from servers that predate it.
   */
  sources: z.array(BillingCreditSourceSpend).max(BILLING_CREDIT_SPEND_SOURCES.length).optional(),
});

export const BillingCreditDailySpend = z.object({
  accountId: z.uuid(),
  from: BillingCreditSpendDay,
  to: BillingCreditSpendDay,
  /** Days with spend, oldest first; days without any are left out. */
  days: z
    .array(BillingCreditSpendTotals.extend({ day: BillingCreditSpendDay }))
    .max(BILLING_CREDIT_DAILY_SPEND_MAX_DAYS),
  /** The hour ending at `hourEndingAt`, when asked. */
  hour: BillingCreditSpendTotals.extend({
    start: z.iso.datetime(),
    end: z.iso.datetime(),
  }).nullable(),
});
export type BillingCreditDailySpend = z.infer<typeof BillingCreditDailySpend>;
