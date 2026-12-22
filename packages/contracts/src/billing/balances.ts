import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { BillingPlanBalance } from "../subscription-plans";

export const PromotionalCreditScope = /* @__PURE__ */ defineSchema(() =>
  z.object({
    label: primitives.string.trim().min(1).max(120),
    eligibleModelIds: z.array(primitives.string.trim().min(1).max(200)).min(1).max(40),
  }),
);

export type PromotionalCreditScope = z.infer<typeof PromotionalCreditScope>;

export const PromotionalCreditBalance = /* @__PURE__ */ defineSchema(() =>
  PromotionalCreditScope.extend({
    grantId: primitives.uuid,
    remainingMicros: primitives.nonnegativeInteger,
    /** Also pays for dictation and live voice, like general credits (signup credits). */
    coversVoice: primitives.optionalBoolean,
    /** Monthly scoped allowance; allocated before other promotions. */
    planCredit: primitives.optionalBoolean,
    /** Free funding excluded from new admission while an abuse hold is active. */
    held: primitives.optionalBoolean,
  }),
);

export type PromotionalCreditBalance = z.infer<typeof PromotionalCreditBalance>;

export const BillingBalance = /* @__PURE__ */ defineSchema(() =>
  z.object({
    accountId: primitives.uuid,
    balanceMicros: z.number().int(),
    currency: z.literal("usd"),
    updatedAt: primitives.string,
    /** General credits, including unrestricted legacy grants. May be negative after use. */
    generalBalanceMicros: z.number().int().optional(),
    /**
     * Credits: general credit outside the monthly plan allowance (top-ups,
     * operator and unrestricted legacy grants). API usage spends only this.
     * May be negative after use.
     */
    creditsMicros: z.number().int().optional(),
    /**
     * Credit debt that API work ran up (negative credits, up to the account's
     * API spending). Plan credit never repays it, so app use still sees the
     * whole plan credit. Absent means none.
     */
    apiDebtMicros: primitives.nonnegativeInteger.optional(),
    /**
     * Paid credit the bring-your-own-key platform fee may draw: an active
     * paid plan's remaining credit (app use only) and credits that were paid
     * for (top-ups and operator grants) and not yet spent, never Free,
     * signup or promotional credit. Ordinary spending draws promotional
     * credits first. `paidCreditsMicros` is present only on fee reads.
     */
    paidPlanCreditMicros: primitives.nonnegativeInteger.optional(),
    paidCreditsMicros: primitives.nonnegativeInteger.optional(),
    /** Own-key platform fees charged this calendar month (UTC). Absent means none. */
    byokPlatformFeeMonthMicros: primitives.nonnegativeInteger.optional(),
    /**
     * Own-key fees that ran past paid credit (parallel calls settle after
     * use). The next top-up repays it; promotional credit never does.
     */
    byokFeeDebtMicros: primitives.nonnegativeInteger.optional(),
    promotionalCredits: z.array(PromotionalCreditBalance).optional(),
    heldCreditMicros: primitives.nonnegativeInteger.optional(),
    heldGeneralCreditMicros: primitives.nonnegativeInteger.optional(),
    promotionDecision: z.enum(["eligible", "verification_required", "held", "denied"]).optional(),
    /** Absent/null until an operator or subscription worker activates this organization. */
    plan: BillingPlanBalance.nullable().optional(),
  }),
);

export type BillingBalance = z.infer<typeof BillingBalance>;

export const CreateCheckoutRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    accountId: primitives.optionalUuid,
    /**
     * Credits to buy. Required unless `promotionCode` is given; a fixed-amount
     * USD code then sets the amount, so a $100 code buys exactly $100 of credits.
     */
    amountUsd: z
      .number()
      .min(5)
      .max(10_000)
      .refine(
        (value) => Number.isFinite(value) && Math.abs(value - Math.round(value * 100) / 100) < 1e-9,
        { message: "amountUsd must use cent precision" },
      )
      .optional(),
    /** A Stripe promotion code to apply up front, as the customer typed it. */
    promotionCode: primitives.string.trim().min(1).max(64).optional(),
    successUrl: z.string().url().optional(),
    cancelUrl: z.string().url().optional(),
  }),
);

export type CreateCheckoutRequest = z.infer<typeof CreateCheckoutRequest>;

export const CreateCheckoutResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    checkoutSessionId: primitives.string,
    url: z.string().url(),
    /** The credits this checkout grants once it completes. */
    amountUsd: z.number().optional(),
    promotionalScope: PromotionalCreditScope.optional(),
  }),
);

export type CreateCheckoutResponse = z.infer<typeof CreateCheckoutResponse>;

/**
 * Where one checkout stands: Stripe's session status, and whether its credits
 * reached the organization's balance. Credits post from Stripe's webhook; this
 * read also settles a completed checkout whose webhook has not arrived yet.
 */
export const BillingCheckoutStatus = /* @__PURE__ */ defineSchema(() =>
  z.object({
    checkoutSessionId: primitives.string,
    status: z.enum(["open", "complete", "expired"]),
    credit: z.object({
      state: z.enum(["pending", "granted"]),
      amountMicros: z.number().int(),
      currency: z.literal("usd"),
      /** True when a coupon covered the whole checkout, so nothing was charged. */
      free: primitives.boolean,
      promotionalScope: PromotionalCreditScope.optional(),
    }),
    balance: BillingBalance.nullable(),
  }),
);

export type BillingCheckoutStatus = z.infer<typeof BillingCheckoutStatus>;

export const CreateBillingPortalRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    accountId: primitives.optionalUuid,
    returnUrl: z.string().url().optional(),
  }),
);

export type CreateBillingPortalRequest = z.infer<typeof CreateBillingPortalRequest>;

export const CreateBillingPortalResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    portalSessionId: primitives.string,
    url: z.string().url(),
  }),
);

export type CreateBillingPortalResponse = z.infer<typeof CreateBillingPortalResponse>;

/** Query for one page of an organization's payments, newest first. */
export const ListBillingReceiptsQuery = /* @__PURE__ */ defineSchema(() =>
  z.object({
    accountId: primitives.optionalUuid,
    /** The nextCursor of the previous page. */
    cursor: z
      .string()
      .regex(/^ch_[A-Za-z0-9]{1,250}$/)
      .optional(),
    limit: z.coerce.number().int().min(1).max(50).default(10),
  }),
);

export type ListBillingReceiptsQuery = z.input<typeof ListBillingReceiptsQuery>;

/**
 * One successful payment and where to download its receipt: plan invoices,
 * credit purchases and automatic top-ups alike. Amounts are in the currency's
 * smallest unit (cents for USD).
 */
export const BillingReceipt = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.string,
    createdAt: primitives.dateTime,
    kind: z.enum(["plan", "credits", "auto_top_up", "other"]),
    /** What the payment was for, in a few words. */
    description: primitives.string,
    amount: primitives.nonnegativeInteger,
    currency: primitives.string,
    amountRefunded: primitives.nonnegativeInteger,
    refunded: primitives.boolean,
    /** Stripe's receipt for the payment. */
    receiptUrl: z.string().url().nullable(),
    /** The invoice page and PDF when the payment paid an invoice. */
    invoiceUrl: z.string().url().nullable(),
    invoicePdfUrl: z.string().url().nullable(),
  }),
);

export type BillingReceipt = z.infer<typeof BillingReceipt>;

export const ListBillingReceiptsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    receipts: z.array(BillingReceipt),
    nextCursor: primitives.nullableString,
  }),
);

export type ListBillingReceiptsResponse = z.infer<typeof ListBillingReceiptsResponse>;
