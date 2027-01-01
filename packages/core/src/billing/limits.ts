import {
  antigravitySubscriptionOffersModel,
  claudeCodeEnabledFor,
  cursorSubscriptionOffersModel,
  personalOnlySubscriptionName,
  configuredStaticUsageLimits,
  canonicalizeConfiguredModelId,
  resolveModelProviderForTurn,
  type Settings,
} from "@opengeni/config";
import {
  API_CREDITS_REQUIRED_CODE,
  API_CREDITS_REQUIRED_MESSAGE,
  BYOK_PAID_CREDIT_REQUIRED_CODE,
  SUBSCRIPTION_PLAN_REQUIRED_CODE,
  SUBSCRIPTION_PLAN_REQUIRED_MESSAGE,
  SUBSCRIPTION_API_UNAVAILABLE_CODE,
  SUBSCRIPTION_API_UNAVAILABLE_MESSAGE,
  type BillingOrigin,
} from "@opengeni/contracts";
import { isClaudeCodeModelId } from "@opengeni/contracts/claude-subscription-model-ids";
import {
  byokPaidCreditRefusalMessage,
  byokPlatformFeeActive,
  connectedSubscriptionsRefusedForOrigin,
  ownModelFunding,
  ownSubscriptionPlanAllows,
} from "./byok-platform-fee";
import type {
  LimitAction,
  LimitDecision,
  SessionTurnSource,
  TurnInitiator,
  TurnInitiatorContext,
} from "@opengeni/contracts";
import {
  checkWorkspaceAllowance,
  countActiveApiKeysForWorkspace,
  countActiveOrganizationApiKeysForAccount,
  countScheduledTasksForWorkspace,
  countWorkspacesForAccount,
  chargeBillingOrigin,
  getByokFeeSpendableBalance,
  getSpendableCreditBalance,
  isCodexBilledTurn,
  readSubscriptionCoreFunding,
  recordUsageEvent,
  sumUsageQuantity,
} from "@opengeni/db";
import {
  ACCOUNT_DENIED_CODE,
  ACCOUNT_DENIED_MESSAGE,
  isAccountDenied,
} from "@opengeni/db/account-denial";
import { HTTPException } from "hono/http-exception";
import type { ApiRouteDeps } from "../dependencies";

export type LimitDependencies = Pick<ApiRouteDeps, "db" | "settings">;

/** Deterministic/local embeddings never debit credits, even in paid mode. */
export function paidDocumentEmbedding(settings: Settings): boolean {
  return (
    settings.documentEmbeddingBillingMode === "credits" &&
    settings.documentEmbeddingProvider === "openai"
  );
}

/** Round up each provider request so a positive input cannot become a free debit. */
export function documentEmbeddingCostMicros(settings: Settings, inputBytes: number): number {
  if (!Number.isSafeInteger(inputBytes) || inputBytes < 0)
    throw new Error("invalid embedding bytes");
  const amount =
    (BigInt(inputBytes) * BigInt(settings.documentEmbeddingRateMicrosPerMillionBytes) + 999_999n) /
    1_000_000n;
  if (amount > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error("embedding cost exceeds safe integer");
  return Number(amount);
}

export type LimitCheckInput = {
  accountId: string;
  workspaceId?: string;
  /** Frozen causal human, never the API key or service admitting the work. */
  initiatingHumanSubjectId?: string | null;
  acceptedTurn?: { sessionId: string; turnId: string };
  action: LimitAction;
  quantity?: number;
  // The turn's model id, when the action represents an agent turn. The model's
  // deployment cost controls credit/cost gates; upstream metering independently
  // controls the token cap. Connected subscriptions still require live workspace
  // readiness. Non-model infra actions leave this undefined.
  model?: string | null;
  /**
   * Who pays for the work (`BillingOrigin`). API work spends credits only,
   * never plan or promotional credit. Omitted uses the request's origin.
   */
  billingOrigin?: BillingOrigin | null;
};

/** Credit refusals: payment stops (402) with an Add credits action. */
export const CREDIT_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "insufficient_credits",
  API_CREDITS_REQUIRED_CODE,
  BYOK_PAID_CREDIT_REQUIRED_CODE,
  SUBSCRIPTION_PLAN_REQUIRED_CODE,
]);

export function modelFundingForAdmission(
  settings: Settings,
  model: string | null | undefined,
  codexBilled: boolean,
  /**
   * The shared core's live funding answer for a connected subscription that
   * has cut over to the core (`coreRoutedSubscriptionFunding`); undefined
   * keeps the legacy answer.
   */
  coreRoutedFunding?: boolean,
): {
  fundedWithoutCredits: boolean;
  countsTowardTokenCap: boolean;
  byok: boolean;
  ownSubscription: boolean;
} {
  const resolvedModel = model ? resolveModelProviderForTurn(settings, model)?.model : null;
  const codexSubscriptionModel =
    resolvedModel?.credentialSource.kind === "connected_subscription" &&
    resolvedModel.credentialSource.provider === "codex";
  const funding = ownModelFunding(resolvedModel);
  const fundedWithoutCredits =
    codexBilled ||
    (coreRoutedFunding ??
      (resolvedModel != null && !codexSubscriptionModel && resolvedModel.cost !== "credits"));
  return {
    // A Codex namespace/definition never bypasses credits by itself: the live
    // workspace credential predicate above remains authoritative. Claude's
    // static overlay is likewise secret-free on its legacy route; its
    // worker/provider admission owns live account selection before any
    // upstream request can occur. On the core route (the only SuperGrok
    // route) the core's funding answer is authoritative instead.
    fundedWithoutCredits,
    countsTowardTokenCap:
      !codexBilled && resolvedModel != null && resolvedModel.billing.upstreamPayer === "deployment",
    // The person's own API key serves it: it pays the platform fee from paid
    // credit. Their own subscription pays no fee but needs a paid plan. A
    // deployment-funded free model is neither.
    byok: fundedWithoutCredits && !codexBilled && funding === "api_key",
    ownSubscription: fundedWithoutCredits && (codexBilled || funding === "subscription"),
  };
}

/**
 * The shared core's funding answer for a non-Codex connected subscription
 * whose provider has cut over (design 5.3, EP-N19): the provider-neutral form
 * of `isCodexBilledTurn`, with explicit workspace, causal human, accepted
 * work and model. Undefined for every other model (no read). Codex keeps
 * `isCodexBilledTurn`.
 * A provider opts in at its own chat placement step and only while it is
 * enabled on the deployment, as its catalog readiness does.
 */
const CORE_ROUTED_FUNDING: Partial<Record<string, (settings: Settings) => boolean>> = {
  xai: (settings) => settings.supergrokSubscriptionEnabled,
  antigravity: (settings) => settings.antigravitySubscriptionEnabled,
  cursor: (settings) => settings.cursorSubscriptionEnabled,
  claude: (settings) => settings.claudeSubscriptionEnabled,
};

function personalOnlyModelNotOffered(settings: Settings, model: string): boolean {
  return (
    personalOnlySubscriptionName(model) !== null &&
    !antigravitySubscriptionOffersModel(settings, model) &&
    !cursorSubscriptionOffersModel(settings, model)
  );
}

/** A Claude Code model the person behind the work is not on the deployment's list for. */
export function claudeCodeRefusedFor(
  settings: Settings,
  model: string | null | undefined,
  subjectId: string | null | undefined,
): boolean {
  return !!model && isClaudeCodeModelId(model) && !claudeCodeEnabledFor(settings, subjectId);
}
export const CLAUDE_CODE_REFUSED_MESSAGE =
  "Claude Code is not available to you here. Choose another model.";

/** The connected subscription this model runs on, while the deployment offers it. */
export function connectedSubscriptionProvider(settings: Settings, model: string): string | null {
  if (personalOnlyModelNotOffered(settings, model)) return null;
  const source = resolveModelProviderForTurn(settings, model)?.model.credentialSource;
  if (source?.kind !== "connected_subscription") return null;
  const enabled =
    source.provider === "codex"
      ? settings.codexSubscriptionEnabled
      : CORE_ROUTED_FUNDING[source.provider]?.(settings);
  return enabled ? source.provider : null;
}

export async function coreRoutedSubscriptionFunding(
  db: LimitDependencies["db"],
  settings: Settings,
  input: {
    accountId: string;
    workspaceId: string;
    model: string | null | undefined;
    subjectId: string | null;
    acceptedTurn?: { sessionId: string; turnId: string };
  },
): Promise<boolean | undefined> {
  if (!input.model) return undefined;
  if (personalOnlyModelNotOffered(settings, input.model)) return false;
  const source = resolveModelProviderForTurn(settings, input.model)?.model.credentialSource;
  if (source?.kind !== "connected_subscription") return undefined;
  if (!CORE_ROUTED_FUNDING[source.provider]?.(settings)) return undefined;
  return await readSubscriptionCoreFunding(db, {
    provider: source.provider,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
    productModelId: input.model,
    ...(input.acceptedTurn ? { acceptedTurn: input.acceptedTurn } : {}),
  });
}

export async function requireLimit(deps: LimitDependencies, input: LimitCheckInput): Promise<void> {
  const decision = await checkLimit(deps, input);
  if (decision.allowed) {
    return;
  }
  throw new HTTPException(
    decision.code === "subscription_unavailable"
      ? 422
      : decision.code === SUBSCRIPTION_API_UNAVAILABLE_CODE || decision.code === ACCOUNT_DENIED_CODE
        ? 403
        : CREDIT_REFUSAL_CODES.has(decision.code) || decision.code === "allowance_exhausted"
          ? 402
          : 429,
    {
      message: decision.message,
      cause: decision,
    },
  );
}

export async function checkLimit(
  deps: LimitDependencies,
  input: LimitCheckInput,
): Promise<LimitDecision> {
  // A denied organization runs no agent work, whoever pays for it.
  if (isCostlyAction(input.action) && (await isAccountDenied(deps.db, input.accountId))) {
    return { allowed: false, code: ACCOUNT_DENIED_CODE, message: ACCOUNT_DENIED_MESSAGE };
  }
  if (
    isCostlyAction(input.action) &&
    claudeCodeRefusedFor(deps.settings, input.model, input.initiatingHumanSubjectId)
  ) {
    return {
      allowed: false,
      code: "subscription_unavailable",
      message: CLAUDE_CODE_REFUSED_MESSAGE,
    };
  }
  // Refuse the route even when its connection is unavailable. A paid plan or
  // credits cannot make an API request eligible for a connected subscription.
  if (
    isCostlyAction(input.action) &&
    connectedSubscriptionsRefusedForOrigin(
      deps.settings,
      chargeBillingOrigin(input.billingOrigin),
    ) &&
    ownModelFunding(
      input.model ? resolveModelProviderForTurn(deps.settings, input.model)?.model : null,
    ) === "subscription"
  ) {
    return {
      allowed: false,
      code: SUBSCRIPTION_API_UNAVAILABLE_CODE,
      message: SUBSCRIPTION_API_UNAVAILABLE_MESSAGE,
    };
  }
  // Resolve the canonical codex-billed predicate ONCE. Returns false for any
  // action that carries no model (infra caps) or any codex/<slug> model without
  // an active credential — so the bypass never triggers on the prefix alone.
  const codexBilled = input.workspaceId
    ? await isCodexBilledTurn({
        db: deps.db,
        settings: deps.settings,
        workspaceId: input.workspaceId,
        model: input.model,
        // On the shared Codex core the causal human's own personal
        // connection in their Personal workspace also funds the turn.
        accountId: input.accountId,
        subjectId: input.initiatingHumanSubjectId ?? null,
        ...(input.acceptedTurn ? { acceptedTurn: input.acceptedTurn } : {}),
      })
    : false;
  const coreFunding = input.workspaceId
    ? await coreRoutedSubscriptionFunding(deps.db, deps.settings, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        model: input.model,
        subjectId: input.initiatingHumanSubjectId ?? null,
        ...(input.acceptedTurn ? { acceptedTurn: input.acceptedTurn } : {}),
      })
    : undefined;
  const personalOnly = personalOnlySubscriptionName(input.model);
  if (personalOnly && coreFunding !== true) {
    return {
      allowed: false,
      code: "subscription_unavailable",
      message: `Your ${personalOnly} subscription cannot serve this model here.`,
    };
  }
  const { fundedWithoutCredits, countsTowardTokenCap, byok, ownSubscription } =
    modelFundingForAdmission(deps.settings, input.model, codexBilled, coreFunding);
  const creditDecision = await checkCreditBalance(
    deps,
    input,
    fundedWithoutCredits,
    byok,
    ownSubscription,
  );
  if (!creditDecision.allowed) {
    return creditDecision;
  }
  if (isCostlyAction(input.action) && input.workspaceId) {
    const refusal = await checkWorkspaceAllowance(deps.db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      subjectId: input.initiatingHumanSubjectId ?? null,
      ...(fundedWithoutCredits ? { fundedWithoutCredits: true } : {}),
    });
    if (refusal) return { allowed: false, ...refusal };
  }
  if (deps.settings.usageLimitsMode !== "static" && deps.settings.usageLimitsMode !== "managed") {
    return { allowed: true };
  }
  return await checkStaticCaps(deps, input, {
    fundedWithoutCredits,
    countsTowardTokenCap,
  });
}

async function checkCreditBalance(
  deps: LimitDependencies,
  input: LimitCheckInput,
  externallyBilled: boolean,
  byok = false,
  ownSubscription = false,
): Promise<LimitDecision> {
  if (externallyBilled) {
    // The person's own subscription pays no fee but needs a paid plan.
    if (ownSubscription && isCostlyAction(input.action)) {
      return await checkOwnSubscriptionPlan(deps, input.accountId, input.billingOrigin);
    }
    // Paid outside Opengeni; the person's own key still pays the platform fee.
    if (
      byok &&
      byokPlatformFeeActive(deps.settings, input.accountId) &&
      isCostlyAction(input.action)
    ) {
      return await checkByokPaidCredit(deps, input.accountId, input.billingOrigin);
    }
    return { allowed: true };
  }
  if (!usesCreditLimits(deps) || !isCostlyAction(input.action)) {
    return { allowed: true };
  }
  const origin = chargeBillingOrigin(input.billingOrigin);
  const balance = await getSpendableCreditBalance(
    deps.db,
    input.accountId,
    input.model ? canonicalizeConfiguredModelId(deps.settings, input.model) : undefined,
    undefined,
    undefined,
    origin,
  );
  if (balance.balanceMicros > 0) {
    return { allowed: true };
  }
  if (origin === "api") {
    return {
      allowed: false,
      code: API_CREDITS_REQUIRED_CODE,
      message: API_CREDITS_REQUIRED_MESSAGE,
    };
  }
  return {
    allowed: false,
    code: "insufficient_credits",
    message: input.model
      ? "No credits available for this model. Choose a model covered by your promotional credits or add credits."
      : "No general credits available. Promotional credits cover eligible models only.",
  };
}

/**
 * Bring-your-own-key admission: the platform fee is payable only from paid
 * credit (a paid plan's credit for app use, then paid-for credits).
 */
export async function checkByokPaidCredit(
  deps: Pick<LimitDependencies, "db">,
  accountId: string,
  billingOrigin?: BillingOrigin | null,
): Promise<LimitDecision> {
  const balance = await getByokFeeSpendableBalance(deps.db, accountId, billingOrigin);
  return balance.balanceMicros > 0
    ? { allowed: true }
    : {
        allowed: false,
        code: BYOK_PAID_CREDIT_REQUIRED_CODE,
        message: byokPaidCreditRefusalMessage(balance, chargeBillingOrigin(billingOrigin)),
      };
}

/**
 * Own-subscription admission: unlimited use on a paid plan of at least $20 a
 * month, refused on Free with the one action that fixes it (upgrading).
 */
export async function checkOwnSubscriptionPlan(
  deps: Pick<LimitDependencies, "db" | "settings">,
  accountId: string,
  billingOrigin?: BillingOrigin | null,
): Promise<LimitDecision> {
  if (connectedSubscriptionsRefusedForOrigin(deps.settings, chargeBillingOrigin(billingOrigin))) {
    return {
      allowed: false,
      code: SUBSCRIPTION_API_UNAVAILABLE_CODE,
      message: SUBSCRIPTION_API_UNAVAILABLE_MESSAGE,
    };
  }
  return (await ownSubscriptionPlanAllows(deps.db, deps.settings, accountId))
    ? { allowed: true }
    : {
        allowed: false,
        code: SUBSCRIPTION_PLAN_REQUIRED_CODE,
        message: SUBSCRIPTION_PLAN_REQUIRED_MESSAGE,
      };
}

async function checkStaticCaps(
  deps: LimitDependencies,
  input: LimitCheckInput,
  funding: { fundedWithoutCredits: boolean; countsTowardTokenCap: boolean },
): Promise<LimitDecision> {
  const limits = configuredStaticUsageLimits(deps.settings);
  if (
    limits.maxMonthlyCostMicrosPerAccount &&
    isCostlyAction(input.action) &&
    !funding.fundedWithoutCredits
  ) {
    const used = await sumUsageQuantity(deps.db, {
      accountId: input.accountId,
      eventType: "model.cost",
      since: startOfUtcMonth(),
    });
    if (used >= limits.maxMonthlyCostMicrosPerAccount) {
      return blocked(
        "max_monthly_cost_micros_per_account",
        `monthly model cost limit reached (${limits.maxMonthlyCostMicrosPerAccount} micros)`,
      );
    }
  }
  switch (input.action) {
    case "workspace:create": {
      if (!limits.maxWorkspacesPerAccount) {
        return { allowed: true };
      }
      const count = await countWorkspacesForAccount(deps.db, input.accountId);
      return count < limits.maxWorkspacesPerAccount
        ? { allowed: true }
        : blocked(
            "max_workspaces_per_account",
            `workspace limit reached (${limits.maxWorkspacesPerAccount})`,
          );
    }
    case "api_key:create": {
      if (!limits.maxApiKeysPerWorkspace) {
        return { allowed: true };
      }
      const count = input.workspaceId
        ? await countActiveApiKeysForWorkspace(deps.db, input.workspaceId)
        : await countActiveOrganizationApiKeysForAccount(deps.db, input.accountId);
      return count < limits.maxApiKeysPerWorkspace
        ? { allowed: true }
        : blocked(
            "max_api_keys_per_workspace",
            `API key limit reached (${limits.maxApiKeysPerWorkspace})`,
          );
    }
    case "schedule:create": {
      if (!limits.maxSchedulesPerWorkspace || !input.workspaceId) {
        return { allowed: true };
      }
      const count = await countScheduledTasksForWorkspace(deps.db, input.workspaceId);
      return count < limits.maxSchedulesPerWorkspace
        ? { allowed: true }
        : blocked(
            "max_schedules_per_workspace",
            `scheduled task limit reached (${limits.maxSchedulesPerWorkspace})`,
          );
    }
    case "file:upload": {
      if (!limits.maxFileUploadBytes || !input.quantity) {
        return { allowed: true };
      }
      return input.quantity <= limits.maxFileUploadBytes
        ? { allowed: true }
        : blocked(
            "max_file_upload_bytes",
            `file upload exceeds static limit of ${limits.maxFileUploadBytes} bytes`,
          );
    }
    case "agent_run:create": {
      return await checkMonthlyAgentRuns(deps, limits, input.workspaceId, input.quantity ?? 0);
    }
    case "tokens:consume": {
      if (
        !funding.countsTowardTokenCap ||
        !limits.maxMonthlyTokensPerWorkspace ||
        !input.workspaceId
      ) {
        return { allowed: true };
      }
      const used = await sumUsageQuantity(deps.db, {
        workspaceId: input.workspaceId,
        eventType: "model.tokens",
        since: startOfUtcMonth(),
      });
      const requested = input.quantity ?? 0;
      return used + requested <= limits.maxMonthlyTokensPerWorkspace
        ? { allowed: true }
        : blocked(
            "max_monthly_tokens_per_workspace",
            `monthly token limit reached (${limits.maxMonthlyTokensPerWorkspace})`,
          );
    }
    case "document:index": {
      if (!limits.maxDocumentIndexedChunksPerWorkspace || !input.workspaceId) {
        return { allowed: true };
      }
      const used = await sumUsageQuantity(deps.db, {
        workspaceId: input.workspaceId,
        eventType: "document.indexed",
        since: startOfUtcMonth(),
      });
      const requested = input.quantity ?? 0;
      return used + requested <= limits.maxDocumentIndexedChunksPerWorkspace
        ? { allowed: true }
        : blocked(
            "max_document_indexed_chunks_per_workspace",
            `monthly document indexing limit reached (${limits.maxDocumentIndexedChunksPerWorkspace} chunks)`,
          );
    }
  }
}

export async function recordWorkspaceUsage(
  deps: LimitDependencies,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId?: string | null;
    eventType: "agent_run.created" | "file.uploaded" | "document.indexed" | "scheduled_task.fired";
    quantity: number;
    unit: string;
    sourceResourceType: string;
    sourceResourceId: string;
    sessionId?: string | null;
    turnId?: string | null;
    turnAttemptId?: string | null;
    initiator?: TurnInitiator | null;
    initiatorContext?: TurnInitiatorContext;
    origin?: SessionTurnSource | null;
    idempotencyKey: string;
  },
): Promise<void> {
  await recordUsageEvent(deps.db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId: input.subjectId ?? null,
    eventType: input.eventType,
    quantity: input.quantity,
    unit: input.unit,
    sourceResourceType: input.sourceResourceType,
    sourceResourceId: input.sourceResourceId,
    sessionId: input.sessionId ?? null,
    turnId: input.turnId ?? null,
    turnAttemptId: input.turnAttemptId ?? null,
    initiator:
      input.initiator ?? (input.subjectId ? { kind: "subject", subjectId: input.subjectId } : null),
    ...(input.initiatorContext ? { initiatorContext: input.initiatorContext } : {}),
    origin: input.origin ?? null,
    idempotencyKey: input.idempotencyKey,
  });
}

function usesCreditLimits(deps: LimitDependencies): boolean {
  return deps.settings.billingMode === "stripe" || deps.settings.usageLimitsMode === "managed";
}

function isCostlyAction(action: LimitAction): boolean {
  // Document admission retains the monthly chunk quota above, but parsing and
  // source retention do not consume embedding credits. The worker admits paid
  // embedding separately and settles its actual provider input after use.
  return action === "agent_run:create" || action === "tokens:consume";
}

function blocked(code: string, message: string): LimitDecision {
  return { allowed: false, code, message };
}

async function checkMonthlyAgentRuns(
  deps: LimitDependencies,
  limits: ReturnType<typeof configuredStaticUsageLimits>,
  workspaceId: string | null | undefined,
  requested: number,
): Promise<LimitDecision> {
  if (!limits.maxMonthlyAgentRunsPerWorkspace || !workspaceId) return { allowed: true };
  const used = await sumUsageQuantity(deps.db, {
    workspaceId,
    eventType: "agent_run.created",
    since: startOfUtcMonth(),
  });
  return used + requested <= limits.maxMonthlyAgentRunsPerWorkspace
    ? { allowed: true }
    : blocked(
        "max_monthly_agent_runs_per_workspace",
        `monthly agent run limit reached (${limits.maxMonthlyAgentRunsPerWorkspace})`,
      );
}

/**
 * The monthly agent run limit alone: of the checks `requireLimit` makes for
 * `agent_run:create`, the only one that more runs of the same work can
 * change. Refuses as `requireLimit` does; no query without a configured limit.
 */
export async function requireMonthlyAgentRunLimit(
  deps: LimitDependencies,
  input: { workspaceId: string; quantity: number },
): Promise<void> {
  if (deps.settings.usageLimitsMode !== "static" && deps.settings.usageLimitsMode !== "managed") {
    return;
  }
  const limits = configuredStaticUsageLimits(deps.settings);
  const decision = await checkMonthlyAgentRuns(deps, limits, input.workspaceId, input.quantity);
  if (!decision.allowed)
    throw new HTTPException(429, { message: decision.message, cause: decision });
}

function startOfUtcMonth(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}
