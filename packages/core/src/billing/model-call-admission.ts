import { configuredStaticUsageLimits, type Settings } from "@opengeni/config";
import {
  API_CREDITS_REQUIRED_MESSAGE,
  SUBSCRIPTION_PLAN_REQUIRED_MESSAGE,
  SUBSCRIPTION_API_UNAVAILABLE_MESSAGE,
  type BillingOrigin,
  type EntitlementsPort,
} from "@opengeni/contracts";
import {
  chargeBillingOrigin,
  checkWorkspaceAllowance,
  getByokFeeSpendableBalance,
  getSpendableCreditBalance,
  sumUsageQuantity,
  type Database,
} from "@opengeni/db";
import { ACCOUNT_DENIED_MESSAGE, isAccountDenied } from "@opengeni/db/account-denial";
import {
  byokPaidCreditRefusalMessage,
  byokPlatformFeeActive,
  connectedSubscriptionsRefusedForOrigin,
  ownSubscriptionPlanAllows,
} from "./byok-platform-fee";

export type ModelCallAdmissionDenial =
  | "account_denied"
  | "subscription_api_unavailable"
  | "insufficient_credits"
  | "allowance_exhausted"
  | "monthly_model_cost_limit"
  | "monthly_token_limit";

export type ModelCallAdmission =
  | { allowed: true; creditPolicyRevision: number | undefined }
  | {
      allowed: false;
      denial: ModelCallAdmissionDenial;
      message: string;
      /** API work found no credits: plan credit never pays for it. */
      apiCreditsRequired?: true;
      /** The person's own key needs paid credit for its platform fee. */
      byokPaidCreditRequired?: true;
      /** The person's own subscription needs a paid plan (Pro or higher). */
      subscriptionPlanRequired?: true;
    };

/**
 * Admission for one stateless model call, with the same funding rules as an
 * agent turn between model calls: an Opengeni-credit model needs a positive
 * spendable balance, the workspace allowance must not be exhausted, and the
 * static monthly caps apply. Admission is a read, never a reservation or an
 * estimate of the call's cost; settlement charges actual usage afterwards.
 * Externally funded calls (subscriptions, workspace or organization keys)
 * skip the credit gate and the token cap; an own key needs paid credit for
 * its platform fee, and an own subscription needs a paid plan.
 */
export async function admitModelCall(
  services: { db: Database; settings: Settings; entitlements?: EntitlementsPort | null },
  input: {
    accountId: string;
    workspaceId: string;
    /** Canonical product model id; scopes model-specific promotional credits. */
    model: string;
    chargesOpenGeniCredits: boolean;
    countsTowardTokenCap: boolean;
    subjectId: string | null;
    /** Who pays: API work needs credits; plan credit never pays for it. */
    billingOrigin?: BillingOrigin | null;
    /** Served by the person's own API key (pays the platform fee). */
    byok?: boolean;
    /** Served by the person's own subscription (needs a paid plan, no fee). */
    ownSubscription?: boolean;
  },
): Promise<ModelCallAdmission> {
  const { settings, db } = services;
  // A denied organization runs no model work, whoever pays for it.
  if (await isAccountDenied(db, input.accountId)) {
    return { allowed: false, denial: "account_denied", message: ACCOUNT_DENIED_MESSAGE };
  }
  const metered = settings.billingMode === "stripe" || settings.usageLimitsMode === "managed";
  let creditPolicyRevision: number | undefined;
  if (
    input.ownSubscription &&
    connectedSubscriptionsRefusedForOrigin(settings, chargeBillingOrigin(input.billingOrigin))
  ) {
    return {
      allowed: false,
      denial: "subscription_api_unavailable",
      message: SUBSCRIPTION_API_UNAVAILABLE_MESSAGE,
    };
  }
  if (
    !input.chargesOpenGeniCredits &&
    input.ownSubscription &&
    !(await ownSubscriptionPlanAllows(db, settings, input.accountId))
  ) {
    return {
      allowed: false,
      denial: "insufficient_credits",
      message: SUBSCRIPTION_PLAN_REQUIRED_MESSAGE,
      subscriptionPlanRequired: true,
    };
  }
  if (
    !input.chargesOpenGeniCredits &&
    input.byok &&
    byokPlatformFeeActive(settings, input.accountId)
  ) {
    const balance = await getByokFeeSpendableBalance(db, input.accountId, input.billingOrigin);
    if (balance.balanceMicros <= 0) {
      return {
        allowed: false,
        denial: "insufficient_credits",
        message: byokPaidCreditRefusalMessage(balance, chargeBillingOrigin(input.billingOrigin)),
        byokPaidCreditRequired: true,
      };
    }
  }
  if (input.chargesOpenGeniCredits && metered) {
    if (services.entitlements) {
      const decision = await services.entitlements.admitRun({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        action: "model_call:create",
        quantity: 1,
      });
      if (!decision.allowed) {
        return {
          allowed: false,
          denial: "insufficient_credits",
          message: decision.reason || "Insufficient workspace credits.",
        };
      }
    } else {
      const origin = chargeBillingOrigin(input.billingOrigin);
      const balance = await getSpendableCreditBalance(
        db,
        input.accountId,
        input.model,
        undefined,
        undefined,
        origin,
      );
      creditPolicyRevision = balance.creditPolicyRevision;
      if (balance.balanceMicros <= 0) {
        return {
          allowed: false,
          denial: "insufficient_credits",
          ...(origin === "api"
            ? { message: API_CREDITS_REQUIRED_MESSAGE, apiCreditsRequired: true as const }
            : { message: "Insufficient workspace credits." }),
        };
      }
    }
  }
  const refusal = await checkWorkspaceAllowance(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
    ...(input.chargesOpenGeniCredits ? {} : { fundedWithoutCredits: true }),
  });
  if (refusal) {
    return { allowed: false, denial: "allowance_exhausted", message: refusal.message };
  }
  if (settings.usageLimitsMode === "static" || settings.usageLimitsMode === "managed") {
    const limits = configuredStaticUsageLimits(settings);
    const since = startOfUtcMonth();
    if (input.chargesOpenGeniCredits && limits.maxMonthlyCostMicrosPerAccount) {
      const used = await sumUsageQuantity(db, {
        accountId: input.accountId,
        eventType: "model.cost",
        since,
      });
      if (used >= limits.maxMonthlyCostMicrosPerAccount) {
        return {
          allowed: false,
          denial: "monthly_model_cost_limit",
          message: "The monthly model cost limit has been reached.",
        };
      }
    }
    if (input.countsTowardTokenCap && limits.maxMonthlyTokensPerWorkspace) {
      const used = await sumUsageQuantity(db, {
        workspaceId: input.workspaceId,
        eventType: "model.tokens",
        since,
      });
      if (used >= limits.maxMonthlyTokensPerWorkspace) {
        return {
          allowed: false,
          denial: "monthly_token_limit",
          message: "The monthly token limit has been reached.",
        };
      }
    }
  }
  return { allowed: true, creditPolicyRevision };
}

function startOfUtcMonth(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}
