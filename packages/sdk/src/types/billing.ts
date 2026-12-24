import type { BillingPlanBalance } from "@opengeni/contracts";

// --- Billing --------------------------------------------------------------------

export type BillingMode = "disabled" | "stripe";

export type EntitlementsMode = "none" | "static" | "managed";

export type PromotionalCreditScope = {
  label: string;
  eligibleModelIds: string[];
};

export type PromotionalCreditBalance = PromotionalCreditScope & {
  grantId: string;
  remainingMicros: number;
  /** Also pays for dictation and live voice, like general credits (signup credits). */
  coversVoice?: boolean | undefined;
  /** Monthly scoped allowance; allocated before other promotions. */
  planCredit?: boolean | undefined;
  /** Free funding unavailable for new admission under an active promotion hold. */
  held?: boolean | undefined;
};

export type BillingBalance = {
  accountId: string;
  balanceMicros: number;
  currency: "usd";
  updatedAt: string;
  generalBalanceMicros?: number | undefined;
  /** Credits outside plan credit (top-ups, operator grants). API usage spends only this. */
  creditsMicros?: number | undefined;
  /** Credit debt from API usage. Plan credit never repays it. */
  apiDebtMicros?: number | undefined;
  /** Paid plan credit the own-key platform fee may draw (app use only). */
  paidPlanCreditMicros?: number | undefined;
  /** Paid-for credits the own-key platform fee may draw. */
  paidCreditsMicros?: number | undefined;
  /** Own-key platform fees charged this calendar month (UTC). */
  byokPlatformFeeMonthMicros?: number | undefined;
  /** Own-key fees that ran past paid credit; the next top-up repays it. */
  byokFeeDebtMicros?: number | undefined;
  promotionalCredits?: PromotionalCreditBalance[] | undefined;
  heldCreditMicros?: number | undefined;
  heldGeneralCreditMicros?: number | undefined;
  promotionDecision?: "eligible" | "verification_required" | "held" | "denied" | undefined;
  plan?: BillingPlanBalance | null | undefined;
};

export const KNOWN_USAGE_EVENT_TYPES = [
  "agent_run.created",
  "agent_run.completed",
  "model.tokens",
  "model.cost",
  "model.provider_cost",
  "model.estimated_provider_cost",
  "file.uploaded",
  "file.deleted",
  "document.indexed",
  "scheduled_task.fired",
  "knowledge_source_sync.fired",
  "knowledge_source_sync.completed",
  "knowledge_source_sync.items",
  "knowledge_source_sync.bytes",
  "api_key.request",
  // sandbox warm-time metering (P2.1) — mirrors contracts UsageEventType.
  "sandbox.warm_seconds",
  "sandbox.warm_cost",
] as const;

export type KnownUsageEventType = (typeof KNOWN_USAGE_EVENT_TYPES)[number];

export type UsageEventType = KnownUsageEventType | (string & {});

export type UsageEvent = {
  /** Stateless usage on the model.cost marker; provider cost is not a credit charge. */
  modelCall?: import("@opengeni/contracts").StatelessModelUsage | undefined;
  /** Caller attribution only; does not select the payer or workspace. */
  tenantLabel?: string | undefined;
  id: string;
  workspaceId: string;
  accountId: string;
  subjectId: string | null;
  eventType: UsageEventType;
  quantity: number;
  unit: string;
  sourceResourceType: string | null;
  sourceResourceId: string | null;
  idempotencyKey: string;
  occurredAt: string;
  recordedAt: string;
  exportedToBillingAt: string | null;
  billingProviderEventId: string | null;
};

export type EntitlementValue = boolean | string | number | string[];

export type Entitlements = Record<string, EntitlementValue>;

export type BillingSummary = {
  mode: BillingMode;
  balance: BillingBalance;
};

export type BillingUsageResponse = {
  balance: BillingBalance;
  usage: UsageEvent[];
};

export type BillingEntitlementsResponse = {
  accountId: string;
  mode: EntitlementsMode;
  entitlements: Entitlements;
};

export type CreateCheckoutRequest = {
  accountId?: string | undefined;
  /**
   * USD amount with cent precision (server enforces min/max). Required unless
   * `promotionCode` is given; a fixed-amount USD code then sets the amount.
   */
  amountUsd?: number | undefined;
  /** A Stripe promotion code to apply up front, as the customer typed it. */
  promotionCode?: string | undefined;
  successUrl?: string | undefined;
  cancelUrl?: string | undefined;
};

export type CreateCheckoutResponse = {
  checkoutSessionId: string;
  url: string;
  /** The credits this checkout grants once it completes. */
  amountUsd?: number | undefined;
  promotionalScope?: PromotionalCreditScope | undefined;
};

/** Where one checkout stands, and whether its credits reached the balance. */
export type BillingCheckoutStatus = {
  checkoutSessionId: string;
  status: "open" | "complete" | "expired";
  credit: {
    state: "pending" | "granted";
    amountMicros: number;
    currency: "usd";
    /** True when a coupon covered the whole checkout, so nothing was charged. */
    free: boolean;
    promotionalScope?: PromotionalCreditScope | undefined;
  };
  balance: BillingBalance | null;
};

export type CreateBillingPortalRequest = {
  accountId?: string | undefined;
  returnUrl?: string | undefined;
};

export type CreateBillingPortalResponse = {
  portalSessionId: string;
  url: string;
};

export type ListBillingReceiptsQuery = {
  accountId?: string | undefined;
  /** The nextCursor of the previous page. */
  cursor?: string | undefined;
  /** Receipts per page, 1 to 50. Defaults to 10. */
  limit?: number | undefined;
};

/**
 * One successful payment and where to download its receipt: plan invoices,
 * credit purchases and automatic top-ups alike. Amounts are in the currency's
 * smallest unit (cents for USD).
 */
export type BillingReceipt = {
  id: string;
  createdAt: string;
  kind: "plan" | "credits" | "auto_top_up" | "other";
  /** What the payment was for, in a few words. */
  description: string;
  amount: number;
  currency: string;
  amountRefunded: number;
  refunded: boolean;
  /** Stripe's receipt for the payment. */
  receiptUrl: string | null;
  /** The invoice page and PDF when the payment paid an invoice. */
  invoiceUrl: string | null;
  invoicePdfUrl: string | null;
};

export type ListBillingReceiptsResponse = {
  receipts: BillingReceipt[];
  nextCursor: string | null;
};
