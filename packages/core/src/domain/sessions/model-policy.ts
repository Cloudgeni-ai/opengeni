import { CODEX_MODEL_ID_PREFIX, isCodexBilledModel } from "@opengeni/codex";
import {
  CLAUDE_CONNECTION_KINDS,
  ORGANIZATION_GATEWAY_MODEL_ID_PREFIX,
  ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX,
  ORGANIZATION_OPPER_MODEL_ID_PREFIX,
  type Settings,
  WORKSPACE_GATEWAY_MODEL_ID_PREFIX,
  WORKSPACE_OPENROUTER_MODEL_ID_PREFIX,
  WORKSPACE_OPPER_MODEL_ID_PREFIX,
  XAI_SUBSCRIPTION_MODEL_ID_PREFIX,
  antigravityProductModelId,
  antigravitySubscriptionOffersModel,
  CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX,
  cursorSubscriptionOffersModel,
  personalOnlySubscriptionName,
  canonicalizeConfiguredModelId,
  claudeProviderId,
  configuredAllowedModels,
  organizationCompatibleConnectionIdOf,
  organizationDirectModelProviderOf,
  policyChargesCreditsForModel,
  policyPredecessorIdsForModel,
  policyProviderIdForModel,
  withCodexCatalogProvider,
} from "@opengeni/config";
import {
  type AccessGrant,
  ModelPolicyRefusedError,
  ModelUnavailableError,
  type Session,
  evaluateWorkspaceModelPolicy,
  isDirectModelId,
} from "@opengeni/contracts";
import { isClaudeSubscriptionModelId } from "@opengeni/contracts/claude-subscription-model-ids";
import { type Database, getWorkspaceModelPolicy } from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import type { ApiRouteDeps } from "../../dependencies";
import { resolveWorkspaceCatalogSettings } from "../../model-catalog";

function isCatalogOverlayModel(modelId: string | null | undefined): boolean {
  return (
    (modelId != null && isDirectModelId(modelId)) ||
    modelId?.startsWith(WORKSPACE_GATEWAY_MODEL_ID_PREFIX) === true ||
    modelId?.startsWith(WORKSPACE_OPENROUTER_MODEL_ID_PREFIX) === true ||
    modelId?.startsWith(ORGANIZATION_GATEWAY_MODEL_ID_PREFIX) === true ||
    modelId?.startsWith(ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX) === true ||
    modelId?.startsWith(WORKSPACE_OPPER_MODEL_ID_PREFIX) === true ||
    modelId?.startsWith(ORGANIZATION_OPPER_MODEL_ID_PREFIX) === true ||
    organizationDirectModelProviderOf(modelId) !== null ||
    organizationCompatibleConnectionIdOf(modelId) !== null ||
    (modelId != null && isClaudeSubscriptionModelId(modelId)) ||
    CLAUDE_CONNECTION_KINDS.some((kind) =>
      ["workspace", "organization"].some((scope) =>
        modelId?.startsWith(claudeProviderId(kind, scope as "workspace" | "organization") + "/"),
      ),
    )
  );
}

/**
 * The one 422 for a model that is not selectable in the live catalog (retired,
 * removed, or never offered). The message keeps its historical text; the typed
 * cause lets the API envelope add `details.code: "model_unavailable"` so
 * clients can ask for another model instead of offering a futile retry.
 */
export function modelUnavailableHttpException(model: string): HTTPException {
  const cause = new ModelUnavailableError(model);
  return new HTTPException(422, { message: cause.message, cause });
}

/**
 * Reject an explicit model that the host does not expose. The set of usable
 * models is the union surfaced by `configuredAllowedModels` (the built-in
 * provider's allow-list plus every registry provider's ids); a `model` outside
 * it cannot be resolved to a provider at run time, so we fail the request at
 * the API edge with 422 rather than enqueuing a turn the worker can't honor.
 *
 * `model` is the effective value selected by the caller's boundary. Top-level
 * omission resolves the new-chat default (`resolveDefaultSessionModel`);
 * child-session omission inherits the worker-signed calling turn before
 * reaching this helper. Centralized here
 * so every model-carrying choke point
 * (create-session, user-message/turn-accept, queued-turn update, and
 * scheduled-task agentConfig — a scheduled task is a session the worker runs
 * later) and the MCP surfaces that share them validate identically and cannot
 * drift.
 */
export function canonicalConfiguredModel(
  settings: Settings,
  model: string | null | undefined,
): string | null | undefined {
  if (model === null || model === undefined) {
    return model;
  }
  const canonicalModel = canonicalizeConfiguredModelId(settings, model);
  if (canonicalModel.startsWith("antigravity/")) {
    // One level's id, as earlier releases stored it, names its family's model.
    if (antigravitySubscriptionOffersModel(settings, canonicalModel))
      return antigravityProductModelId(canonicalModel);
    throw modelUnavailableHttpException(model);
  }
  if (canonicalModel.startsWith(CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX)) {
    if (cursorSubscriptionOffersModel(settings, canonicalModel)) return canonicalModel;
    throw modelUnavailableHttpException(model);
  }
  if (
    canonicalModel.startsWith(CODEX_MODEL_ID_PREFIX) &&
    settings.resolvedCodexModelsJson !== undefined
  ) {
    if (
      settings.codexSubscriptionEnabled &&
      configuredAllowedModels(withCodexCatalogProvider(settings)).includes(canonicalModel)
    ) {
      return canonicalModel;
    }
    throw modelUnavailableHttpException(model);
  }
  if (configuredAllowedModels(settings).includes(canonicalModel)) {
    return canonicalModel;
  }
  // Codex subscription models (codex/<slug>) are injected per-workspace by the
  // worker overlay at turn time, so they are never in the deployment-global
  // allow-list. Accept them at the edge when the feature is enabled — the picker
  // only surfaces them for a connected workspace, and the worker enforces the
  // actual connection (an unconnected workspace fails the turn with a clear
  // "no Codex subscription connected" error rather than a misleading 422 here).
  if (settings.codexSubscriptionEnabled && canonicalModel.startsWith(CODEX_MODEL_ID_PREFIX)) {
    return canonicalModel;
  }
  // SuperGrok subscription models are also discovered per workspace rather
  // than stored in the deployment-global allow-list. Connection availability
  // is enforced by the workspace policy and worker; this edge guard only needs
  // to admit the product-model namespace when the feature is enabled.
  if (
    settings.supergrokSubscriptionEnabled &&
    canonicalModel.startsWith(XAI_SUBSCRIPTION_MODEL_ID_PREFIX)
  ) {
    return canonicalModel;
  }
  throw modelUnavailableHttpException(model);
}

export function assertConfiguredModel(settings: Settings, model: string | null | undefined): void {
  canonicalConfiguredModel(settings, model);
}

/** These routes need the exact turn's frozen personal authority, not a
 * workspace-level prediction made before the message transaction. */
export function requiresAcceptedSubscriptionFunding(model: string): boolean {
  return model.startsWith(CODEX_MODEL_ID_PREFIX) || personalOnlySubscriptionName(model) !== null;
}

/**
 * True when running `productModelId` on this session must first convert its
 * Codex remote_v2 context to portable form. Any model may run on any session:
 * the worker rebuilds portable context from stored history before the first
 * non-Codex turn and keeps the session portable from then on.
 */
export function sessionNeedsPortableModelSwitch(
  session: Pick<Session, "codexCompactionMode">,
  productModelId: string | null | undefined,
): boolean {
  if (productModelId === null || productModelId === undefined) return false;
  if (session.codexCompactionMode !== "remote_v2") return false;
  return !isCodexBilledModel(productModelId);
}

/**
 * Reject a model the WORKSPACE's model policy blocks, at the same choke points
 * as assertConfiguredModel — a 422 at the edge instead of a queued turn the
 * worker's authoritative post-resolution gate would fail. `model` is the
 * EFFECTIVE value the caller is about to persist: pass the explicit value at
 * message/turn-update/scheduled-task edges (omitted inherits an
 * already-validated stored default), but at session CREATION pass the
 * effective model: an omitted model stamps the resolved default onto the
 * session, and under a restricted policy that default may be exactly the
 * provider the policy exists to block.
 */
export async function assertWorkspaceModelPolicyAllows(
  db: Database,
  settings: Settings,
  workspaceId: string,
  model: string | null | undefined,
): Promise<void> {
  if (model === null || model === undefined) {
    return;
  }
  const canonicalModel = canonicalConfiguredModel(settings, model);
  if (canonicalModel === null || canonicalModel === undefined) {
    return;
  }
  const policy = await getWorkspaceModelPolicy(db, workspaceId);
  if (!policy) {
    return;
  }
  const providerId = policyProviderIdForModel(settings, canonicalModel);
  const verdict = evaluateWorkspaceModelPolicy(policy, {
    providerId,
    modelId: canonicalModel,
    chargesCredits: policyChargesCreditsForModel(settings, canonicalModel),
    predecessorModelIds: () => policyPredecessorIdsForModel(settings, canonicalModel),
  });
  if (!verdict.allowed) {
    const message =
      verdict.reason === "credits"
        ? `model "${canonicalModel}" uses credits, which are turned off in this workspace. Choose a model paid by a subscription or API key, or ask a workspace admin to turn credits back on`
        : verdict.reason === "provider"
          ? `model "${canonicalModel}" is not allowed by this workspace's model policy: provider "${providerId}" is not in the allowed providers`
          : `model "${canonicalModel}" is not allowed by this workspace's model policy`;
    // Typed, so a refused new chat can say which rule in words a person reads.
    throw new HTTPException(422, {
      message,
      cause: new ModelPolicyRefusedError(canonicalModel, verdict.reason, message),
    });
  }
}

export async function resolveWorkspaceModelBoundarySettings(
  deps: Pick<ApiRouteDeps, "db" | "settings" | "catalogSourceSettings">,
  grant: AccessGrant,
  workspaceId: string,
  modelIds: readonly (string | null | undefined)[],
  retainedProductModelId?: string | null,
): Promise<Settings> {
  const retainedCatalogModel = isCatalogOverlayModel(retainedProductModelId);
  if (deps.catalogSourceSettings) {
    // The adapter already resolved one exact workspace catalog snapshot for
    // this request. Preserve it for fresh selections, but an existing session
    // may name a retired custom model that the active-only adapter snapshot
    // intentionally omitted. Re-open only the unoverlaid source for that
    // retention lookup; never feed the synthetic workspace provider back
    // through deployment validation.
    if (!retainedCatalogModel) return deps.settings;
  }
  const needsWorkspaceResolution =
    deps.settings.modelCatalogSource === "database" || modelIds.some(isCatalogOverlayModel);
  if (!needsWorkspaceResolution) return deps.settings;
  return (
    await resolveWorkspaceCatalogSettings(deps.db, deps.catalogSourceSettings ?? deps.settings, {
      accountId: grant.accountId,
      workspaceId,
      ...(retainedProductModelId !== undefined ? { retainedProductModelId } : {}),
    })
  ).settings;
}
