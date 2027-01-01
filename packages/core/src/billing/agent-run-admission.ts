import {
  canonicalizeConfiguredModelId,
  personalOnlySubscriptionName,
  resolveModelProviderForTurn,
  configuredStaticUsageLimits,
  type Settings,
} from "@opengeni/config";
import {
  BYOK_UPGRADE_REQUIRED_MESSAGE,
  type BillingOrigin,
  type EntitlementsPort,
} from "@opengeni/contracts";
import {
  byokPaidCreditRefusalMessage,
  byokPlatformFeeActive,
  connectedSubscriptionsRefusedForOrigin,
  ownSubscriptionPlanAllows,
  ownModelFunding,
} from "./byok-platform-fee";
import {
  claudeCodeRefusedFor,
  coreRoutedSubscriptionFunding,
  modelFundingForAdmission,
} from "./limits";
import {
  chargeBillingOrigin,
  checkWorkspaceAllowance,
  getByokFeeSpendableBalance,
  getSpendableCreditBalance,
  isCodexBilledTurn,
  sumUsageQuantity,
  type Database,
} from "@opengeni/db";
import { isAccountDenied } from "@opengeni/db/account-denial";

export type AgentRunAdmissionDenial =
  /** The organization is denied after a review: no agent work until reversed. */
  | "account_denied"
  | "insufficient_credits"
  /** API work found no credits: plan credit never pays for it. */
  | "api_credits_required"
  /** The person's own key found no paid credit for its platform fee. */
  | "byok_paid_credit_required"
  /** The same on the Free plan, where upgrading is the fix. */
  | "byok_upgrade_required"
  /** The person's own subscription needs a paid plan (Pro or higher). */
  | "subscription_plan_required"
  | "subscription_api_unavailable"
  | "subscription_unavailable"
  | "allowance_exhausted"
  | "monthly_model_cost_limit"
  | "monthly_agent_run_limit";

/** Read-only admission shared by service-authored runs and goal Resume. */
export async function agentRunAdmissionDenial(
  services: { db: Database; settings: Settings; entitlements?: EntitlementsPort | null },
  input: {
    accountId: string;
    workspaceId: string;
    model: string;
    requestedAgentRuns: number;
    /** The accepted work's causal human, not the scheduler/service caller. */
    initiatingHumanSubjectId?: string | null;
    acceptedTurn?: { sessionId: string; turnId: string };
    /**
     * Who pays: API work needs credits and cannot use subscriptions. A
     * resolver reads the accepted work's frozen origin once for admission.
     */
    billingOrigin?: BillingOrigin | null | (() => Promise<BillingOrigin | null>);
  },
): Promise<AgentRunAdmissionDenial | null> {
  if (await isAccountDenied(services.db, input.accountId)) return "account_denied";
  if (claudeCodeRefusedFor(services.settings, input.model, input.initiatingHumanSubjectId))
    return "subscription_unavailable";
  const billingOrigin = chargeBillingOrigin(
    typeof input.billingOrigin === "function" ? await input.billingOrigin() : input.billingOrigin,
  );
  const subscriptionsRefused = connectedSubscriptionsRefusedForOrigin(
    services.settings,
    billingOrigin,
  );
  if (
    subscriptionsRefused &&
    ownModelFunding(resolveModelProviderForTurn(services.settings, input.model)?.model) ===
      "subscription"
  ) {
    return "subscription_api_unavailable";
  }
  const codexBilled = await isCodexBilledTurn({
    db: services.db,
    settings: services.settings,
    workspaceId: input.workspaceId,
    model: input.model,
    accountId: input.accountId,
    subjectId: input.initiatingHumanSubjectId ?? null,
    ...(input.acceptedTurn ? { acceptedTurn: input.acceptedTurn } : {}),
  });
  const coreFunding = await coreRoutedSubscriptionFunding(services.db, services.settings, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    model: input.model,
    subjectId: input.initiatingHumanSubjectId ?? null,
    ...(input.acceptedTurn ? { acceptedTurn: input.acceptedTurn } : {}),
  });
  if (personalOnlySubscriptionName(input.model) && coreFunding !== true)
    return "subscription_unavailable";
  const funding = modelFundingForAdmission(
    services.settings,
    input.model,
    codexBilled,
    coreFunding,
  );
  const externallyBilled = funding.fundedWithoutCredits;
  if (funding.ownSubscription && subscriptionsRefused) return "subscription_api_unavailable";
  // The person's own subscription pays no fee; it needs a paid plan.
  if (
    funding.ownSubscription &&
    !(await ownSubscriptionPlanAllows(services.db, services.settings, input.accountId))
  ) {
    return "subscription_plan_required";
  }
  // The person's own key pays the platform fee, payable only from paid credit.
  if (funding.byok && byokPlatformFeeActive(services.settings, input.accountId)) {
    const balance = await getByokFeeSpendableBalance(services.db, input.accountId, billingOrigin);
    if (balance.balanceMicros <= 0) {
      return byokPaidCreditRefusalMessage(balance, billingOrigin) === BYOK_UPGRADE_REQUIRED_MESSAGE
        ? "byok_upgrade_required"
        : "byok_paid_credit_required";
    }
  }
  if (
    !externallyBilled &&
    (services.settings.billingMode === "stripe" || services.settings.usageLimitsMode === "managed")
  ) {
    if (services.entitlements) {
      const decision = await services.entitlements.admitRun({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        action: "agent_run:create",
        quantity: input.requestedAgentRuns,
      });
      if (!decision.allowed) return "insufficient_credits";
    } else {
      const balance = await getSpendableCreditBalance(
        services.db,
        input.accountId,
        canonicalizeConfiguredModelId(services.settings, input.model),
        undefined,
        undefined,
        billingOrigin,
      );
      if (balance.balanceMicros <= 0) {
        return chargeBillingOrigin(billingOrigin) === "api"
          ? "api_credits_required"
          : "insufficient_credits";
      }
    }
  }
  const refusal = await checkWorkspaceAllowance(services.db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId: input.initiatingHumanSubjectId ?? null,
    ...(externallyBilled ? { fundedWithoutCredits: true } : {}),
  });
  if (refusal) return refusal.code;
  if (
    services.settings.usageLimitsMode !== "static" &&
    services.settings.usageLimitsMode !== "managed"
  ) {
    return null;
  }
  const limits = configuredStaticUsageLimits(services.settings);
  if (!externallyBilled && limits.maxMonthlyCostMicrosPerAccount) {
    const used = await sumUsageQuantity(services.db, {
      accountId: input.accountId,
      eventType: "model.cost",
      since: startOfUtcMonth(),
    });
    if (used >= limits.maxMonthlyCostMicrosPerAccount) {
      return "monthly_model_cost_limit";
    }
  }
  if (limits.maxMonthlyAgentRunsPerWorkspace) {
    const used = await sumUsageQuantity(services.db, {
      workspaceId: input.workspaceId,
      eventType: "agent_run.created",
      since: startOfUtcMonth(),
    });
    if (used + input.requestedAgentRuns > limits.maxMonthlyAgentRunsPerWorkspace) {
      return "monthly_agent_run_limit";
    }
  }
  return null;
}

function startOfUtcMonth(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}
