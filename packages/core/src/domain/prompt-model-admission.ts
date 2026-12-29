import { resolveTurnExecutionPolicyV1, type Settings } from "@opengeni/config";
import type {
  AccessGrant,
  BillingOrigin,
  LatencyMode,
  ReasoningEffort,
  Session,
} from "@opengeni/contracts";
import {
  assertSessionIsNotImported,
  type Database,
  type submitHumanPromptInTransaction,
} from "@opengeni/db";

import type { AccessGrantAuthorization } from "../access";
import { requireLimit, requireMonthlyAgentRunLimit } from "../billing/limits";
import { assertReasoningEffortOffered, fitSavedReasoningEffort } from "../default-session-model";
import type { ApiRouteDeps } from "../dependencies";
import { withDeveloperSetupCredentialRestriction } from "../developer-setup-credential-ceiling";
import { lockActiveCustomModelForAdmission, workspaceCustomModelReference } from "../model-catalog";
import { requireSessionUsageLimitAllows } from "../session-usage-limits";
import {
  assertWorkspaceModelPolicyAllows,
  canonicalConfiguredModel,
  modelUnavailableHttpException,
  requiresAcceptedSubscriptionFunding,
  resolveWorkspaceModelBoundarySettings,
} from "./sessions/model-policy";

/**
 * Admit the model, effort and speed of a person's next work in a chat: the
 * task's usage limit, the workspace's catalog and model policy, and who can
 * pay. A typed message and a request spoken in a call are the same work, so
 * both come through here and cannot be admitted differently.
 *
 * The returned `deps` carry the settings of the workspace's own catalog. Every
 * later step must use them: a model only that catalog has is unknown to the
 * deployment's settings and would be priced as credit-funded.
 */
export async function admitPromptModel<
  Deps extends Pick<ApiRouteDeps, "db" | "settings" | "catalogSourceSettings" | "observability">,
>(
  deps: Deps,
  input: {
    grant: AccessGrant;
    authorization: AccessGrantAuthorization | undefined;
    workspaceId: string;
    session: Session;
    /** What the person chose for this work; an absent part follows the chat. */
    picked: {
      model?: string | null | undefined;
      reasoningEffort?: ReasoningEffort | null | undefined;
      latencyMode?: LatencyMode | null | undefined;
    };
    billingOrigin: BillingOrigin;
    boundary: "send" | "steer";
  },
) {
  const { grant, authorization, workspaceId, session, picked, billingOrigin } = input;
  const { accountId } = grant;
  assertSessionIsNotImported(session);
  await requireSessionUsageLimitAllows(
    deps.db,
    { accountId, workspaceId, sessionId: session.id, runtime: true },
    { sink: deps.observability, boundary: input.boundary },
  );
  const settings = await resolveWorkspaceModelBoundarySettings(
    deps,
    grant,
    workspaceId,
    [picked.model ?? session.model],
    session.model,
  );
  if (settings !== deps.settings) {
    deps = {
      ...deps,
      catalogSourceSettings: deps.catalogSourceSettings ?? deps.settings,
      settings,
    };
  }
  const model = canonicalConfiguredModel(settings, picked.model ?? session.model)!;
  await assertWorkspaceModelPolicyAllows(deps.db, settings, workspaceId, model);
  assertReasoningEffortOffered(settings, model, picked.reasoningEffort);
  const turnExecutionPolicy = withDeveloperSetupCredentialRestriction(
    resolveTurnExecutionPolicyV1(settings, {
      modelId: model,
      requestedModelId: picked.model ?? null,
      modelSource: picked.model == null ? "session" : "explicit",
      reasoningEffort:
        picked.reasoningEffort ?? fitSavedReasoningEffort(settings, model, session.reasoningEffort),
      reasoningSource: picked.reasoningEffort == null ? "session" : "explicit",
      latencyMode: picked.latencyMode ?? session.latencyMode,
      latencyModeSource: picked.latencyMode == null ? "session" : "explicit",
    }),
    { grant, authorization, trustedMetadata: [session.metadata] },
  );
  const limit = (initiatingHumanSubjectId: string | null) => ({
    accountId,
    workspaceId,
    initiatingHumanSubjectId,
    action: "agent_run:create" as const,
    quantity: 1,
    model,
    billingOrigin,
  });
  const fundedOnAcceptance = requiresAcceptedSubscriptionFunding(model);
  return {
    deps,
    settings,
    model,
    turnExecutionPolicy,
    /** Before the transaction that accepts the work. */
    requireFunding: async (initiatingHumanSubjectId: string | null): Promise<void> => {
      if (!fundedOnAcceptance) await requireLimit(deps, limit(initiatingHumanSubjectId));
    },
    /**
     * Inside it, once the exact turn's authority is frozen; a refusal rolls the
     * work back. `afterOtherAcceptedWork`: this transaction already accepted
     * other runs, which the check before it could not count. Of that check,
     * only the monthly run limit depends on how many runs there are, so that
     * limit is checked again here, where those runs are visible.
     */
    requireAcceptedFunding: async (
      tx: Database,
      acceptedTurn: { sessionId: string; turnId: string },
      initiatingHumanSubjectId: string | null,
      afterOtherAcceptedWork = false,
    ): Promise<void> => {
      if (fundedOnAcceptance)
        await requireLimit(
          { ...deps, db: tx },
          { ...limit(initiatingHumanSubjectId), acceptedTurn },
        );
      else if (afterOtherAcceptedWork)
        await requireMonthlyAgentRunLimit({ ...deps, db: tx }, { workspaceId, quantity: 1 });
    },
  };
}

type FreshPromptAuthority = Parameters<
  NonNullable<Parameters<typeof submitHumanPromptInTransaction>[1]["beforeFreshPromptCommit"]>
>[1];

/** A workspace's own model may be removed between its choice and the commit. */
export async function requireActiveCustomModelAtCommit(
  tx: Database,
  settings: Settings,
  input: {
    accountId: string;
    workspaceId: string;
    model: string;
    authority: FreshPromptAuthority;
  },
): Promise<void> {
  const { claudeProviderAccountAuthoritySnapshot, claudeAcceptedSource } = input.authority;
  const reference = workspaceCustomModelReference(settings, input.model);
  if (!reference) throw new Error("workspace custom model reference disappeared");
  const active = await lockActiveCustomModelForAdmission(tx, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    reference,
    claudeAuthority: {
      authoritySnapshot: claudeProviderAccountAuthoritySnapshot,
      ...(claudeAcceptedSource ? { acceptedSource: claudeAcceptedSource } : {}),
    },
  });
  if (!active) throw modelUnavailableHttpException(input.model);
}
