import {
  canonicalizeConfiguredModelId,
  isModelAvailableForNewSelection,
  policyChargesCreditsForModel,
  policyPredecessorIdsForModel,
  policyProviderIdForModel,
  resolveModelProvider,
  runnableLatencyModesForModel,
  withCodexCatalogProvider,
  withXaiSubscriptionCatalogProvider,
  personalOnlySubscriptionName,
  withAntigravitySubscriptionCatalogProvider,
  withCursorSubscriptionCatalogProvider,
  type Settings,
} from "@opengeni/config";
import {
  API_CREDITS_REQUIRED_MESSAGE,
  SUBSCRIPTION_API_UNAVAILABLE_MESSAGE,
  evaluateWorkspaceModelPolicy,
  type GoalAdmissionPausedReason,
  type Session,
} from "@opengeni/contracts";
import {
  checkSessionUsageLimitAdmission,
  getWorkspaceModelPolicy,
  readSessionBillingOrigin,
  type Database,
} from "@opengeni/db";
import { ACCOUNT_DENIED_MESSAGE } from "@opengeni/db/account-denial";
import { CLAUDE_CODE_REFUSED_MESSAGE, claudeCodeRefusedFor } from "./billing/limits";
import { resolveWorkspaceCatalogSettings } from "./model-catalog";
import { agentRunAdmissionDenial } from "./billing/agent-run-admission";

export type GoalAdmissionBlock = { pausedReason: GoalAdmissionPausedReason; message: string };

/** Catalog membership never grants access to a connection or changes the selected model. */
export function goalContinuationModelDecision(input: {
  settings: Settings;
  workspaceModelPolicy: Awaited<ReturnType<typeof getWorkspaceModelPolicy>>;
  inheritedModel: string;
  codexCompactionMode?: Session["codexCompactionMode"];
  latencyMode?: Session["latencyMode"];
}): { model: string; blocked: string | null; pausedReason?: GoalAdmissionPausedReason } {
  const subscriptionSettings = input.settings.supergrokSubscriptionEnabled
    ? withXaiSubscriptionCatalogProvider(
        input.settings.codexSubscriptionEnabled
          ? withCodexCatalogProvider(input.settings)
          : input.settings,
      )
    : input.settings.codexSubscriptionEnabled
      ? withCodexCatalogProvider(input.settings)
      : input.settings;
  const model = input.inheritedModel;
  const catalogSettings = model.startsWith("antigravity/")
    ? withAntigravitySubscriptionCatalogProvider(subscriptionSettings, [model])
    : withCursorSubscriptionCatalogProvider(subscriptionSettings, [model]);
  // A redirected (alias) id is checked as the model it now runs on, as turn
  // execution resolves it; the saved id is returned unchanged.
  const productModelId = canonicalizeConfiguredModelId(catalogSettings, model);
  if (!resolveModelProvider(catalogSettings, productModelId)) {
    return {
      model,
      blocked: "The selected model is unavailable. Choose an available model before resuming.",
      pausedReason: "model_unavailable",
    };
  }
  if (!isModelAvailableForNewSelection(catalogSettings, productModelId)) {
    return {
      model,
      blocked: "The selected model has been retired. Choose an available model before resuming.",
      pausedReason: "model_unavailable",
    };
  }
  const policyVerdict =
    input.workspaceModelPolicy === null
      ? null
      : evaluateWorkspaceModelPolicy(input.workspaceModelPolicy, {
          providerId: policyProviderIdForModel(catalogSettings, productModelId),
          modelId: productModelId,
          chargesCredits: policyChargesCreditsForModel(catalogSettings, productModelId),
          predecessorModelIds: () => policyPredecessorIdsForModel(catalogSettings, productModelId),
        });
  if (policyVerdict && !policyVerdict.allowed) {
    return {
      model,
      blocked:
        policyVerdict.reason === "credits"
          ? "Credits are turned off in this workspace. Choose a model paid by a subscription or API key before resuming."
          : "Workspace policy blocks the selected model. Choose an allowed model before resuming.",
      pausedReason: "model_policy",
    };
  }
  if (
    !runnableLatencyModesForModel(catalogSettings, productModelId).includes(
      input.latencyMode ?? "standard",
    )
  ) {
    return {
      model,
      blocked:
        "The selected model does not support this conversation's latency mode. Choose a supported mode or model before resuming.",
      pausedReason: "model_policy",
    };
  }
  return { model, blocked: null };
}

/** The same scoped, secret-free catalog used at ordinary turn admission. */
export async function resolveGoalModelAdmission(
  db: Database,
  settings: Settings,
  input: {
    accountId: string;
    workspaceId: string;
    model: string;
    codexCompactionMode?: Session["codexCompactionMode"];
    latencyMode?: Session["latencyMode"];
  },
) {
  const catalog = await resolveWorkspaceCatalogSettings(db, settings, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    retainedProductModelId: input.model,
  });
  const workspaceModelPolicy = await getWorkspaceModelPolicy(db, input.workspaceId);
  return {
    settings: catalog.settings,
    ...goalContinuationModelDecision({
      settings: catalog.settings,
      workspaceModelPolicy,
      inheritedModel: input.model,
      ...(input.codexCompactionMode ? { codexCompactionMode: input.codexCompactionMode } : {}),
      ...(input.latencyMode ? { latencyMode: input.latencyMode } : {}),
    }),
  };
}

/** Shared with scheduled work; reasons describe the actual admission gate. */
export async function goalRunBudgetBlocked(
  services: Parameters<typeof agentRunAdmissionDenial>[0],
  input: Omit<Parameters<typeof agentRunAdmissionDenial>[1], "requestedAgentRuns">,
): Promise<GoalAdmissionBlock | null> {
  const denial = await agentRunAdmissionDenial(services, { ...input, requestedAgentRuns: 1 });
  if (denial === null) return null;
  const blocks: Record<NonNullable<typeof denial>, GoalAdmissionBlock> = {
    // Reversing the decision restores work; the goal waits for a person's Resume.
    account_denied: { pausedReason: "usage_policy", message: ACCOUNT_DENIED_MESSAGE },
    subscription_unavailable: {
      pausedReason: "model_unavailable",
      message: claudeCodeRefusedFor(services.settings, input.model, input.initiatingHumanSubjectId)
        ? CLAUDE_CODE_REFUSED_MESSAGE
        : `Your ${personalOnlySubscriptionName(input.model) ?? "connected"} subscription cannot serve this model here. Reconnect it or choose another model.`,
    },
    subscription_api_unavailable: {
      pausedReason: "model_unavailable",
      message: SUBSCRIPTION_API_UNAVAILABLE_MESSAGE,
    },
    insufficient_credits: services.entitlements
      ? {
          pausedReason: "usage_policy",
          message: "The application's usage policy blocks another run. Resume when it allows.",
        }
      : {
          pausedReason: "credits",
          message: "Insufficient workspace credits. Add credits before resuming.",
        },
    api_credits_required: {
      pausedReason: "credits",
      message: `${API_CREDITS_REQUIRED_MESSAGE} Add credits before resuming.`,
    },
    byok_paid_credit_required: {
      pausedReason: "credits",
      message: "Add credits to use your own key, then resume.",
    },
    byok_upgrade_required: {
      pausedReason: "credits",
      message: "Upgrade to Pro to use your own key, then resume.",
    },
    subscription_plan_required: {
      pausedReason: "credits",
      message: "Upgrade to Pro to use your own subscription, then resume.",
    },
    allowance_exhausted: {
      pausedReason: "allowance",
      message: "Usage allowance exhausted. Resume when your allowance is available.",
    },
    monthly_model_cost_limit: {
      pausedReason: "budget",
      message: "Monthly model spending limit reached. Resume when the spending limit allows.",
    },
    monthly_agent_run_limit: {
      pausedReason: "usage_limit",
      message: "Monthly agent run limit reached. Resume when the run limit allows.",
    },
  };
  return blocks[denial];
}

/**
 * Per-task usage limit gate for goal continuation and resume. A
 * reached root limit blocks with its own reason; raising or clearing the limit
 * never resumes a goal by itself. A read failure throws (never unlimited).
 */
export async function goalSessionUsageLimitBlocked(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<GoalAdmissionBlock | null> {
  // Server-internal: the goal's session is already authorized, so a private
  // root is enforced rather than read as missing; a missing tree fails closed.
  const admission = await checkSessionUsageLimitAdmission(db, { ...input, runtime: true });
  if (admission.allowed) return null;
  return { pausedReason: "session_usage_limit", message: admission.refusal.message };
}

export class GoalResumeBlockedError extends Error {
  constructor(
    readonly pausedReason: GoalAdmissionPausedReason,
    message: string,
  ) {
    super(message);
    this.name = "GoalResumeBlockedError";
  }
}

/** Called under the goal transition's locks, before counters, events or wakes change. */
export async function assertGoalResumeAllowed(
  services: Parameters<typeof agentRunAdmissionDenial>[0] & { catalogSourceSettings?: Settings },
  session: Pick<Session, "accountId" | "workspaceId" | "model" | "codexCompactionMode"> &
    Partial<Pick<Session, "latencyMode" | "id">>,
  causalTurn: { initiatingHumanSubjectId: string | null } | null,
): Promise<void> {
  const sessionId = session.id;
  if (session.id) {
    const limit = await goalSessionUsageLimitBlocked(services.db, {
      accountId: session.accountId,
      workspaceId: session.workspaceId,
      sessionId: session.id,
    });
    if (limit) throw new GoalResumeBlockedError(limit.pausedReason, limit.message);
  }
  const decision = await resolveGoalModelAdmission(
    services.db,
    services.catalogSourceSettings ?? services.settings,
    session,
  );
  if (decision.blocked) {
    throw new GoalResumeBlockedError(decision.pausedReason!, decision.blocked);
  }
  const block = await goalRunBudgetBlocked(
    { ...services, settings: decision.settings },
    {
      accountId: session.accountId,
      workspaceId: session.workspaceId,
      model: decision.model,
      // Resuming does not lend the clicking user's allowance or credentials.
      initiatingHumanSubjectId: causalTurn?.initiatingHumanSubjectId ?? null,
      // The resumed turn is funded like the chat (an API chat spends credits).
      ...(sessionId
        ? {
            billingOrigin: () =>
              readSessionBillingOrigin(services.db, {
                accountId: session.accountId,
                workspaceId: session.workspaceId,
                sessionId,
              }),
          }
        : {}),
    },
  );
  if (block) throw new GoalResumeBlockedError(block.pausedReason, block.message);
}
