import {
  claimModelRouteProbe,
  clearModelRouteExhaustion,
  readEffectiveModelFallbackOrder,
  readModelRouteExhaustions,
  recordModelRouteExhaustion,
  type Database,
} from "@opengeni/db";
import {
  configuredModels,
  modelSpendsCredits,
  policyPredecessorIdsForModel,
  resolveTurnExecutionPolicyV1,
  type ReasoningSummaries,
  type Settings,
} from "@opengeni/config";
import { evaluateWorkspaceModelPolicy, type TurnExecutionPolicyV1 } from "@opengeni/contracts";
import {
  MODEL_ROUTE_EXHAUSTION_COOLDOWN_MS,
  ModelRouteFallback,
  type ModelRoute,
  type ModelRouteExhaustionStore,
  type OpenGeniRuntime,
} from "@opengeni/runtime";
import { modelRouteFallbacksFor } from "@opengeni/subscriptions";

import { assertTurnModelInferenceResidency } from "./inference-residency-gate";
import {
  lazyToolTransportForTurn,
  modelSupportsImageInputForTurn,
  reasoningSummaryForTurn,
  structuredToolTransportForTurn,
  textVerbosityForTurn,
} from "./tool-policy";

/**
 * Route fallback for a turn on an organization's API-key route (see
 * `@opengeni/runtime` `model-route-fallback.ts`, `docs/model-providers.md`).
 *
 * The organization names fallback routes per route in its fallback order
 * (`organization-openai/*` → `organization-azure-openai/*`). A fallback route
 * serves the turn's model only when it offers the same upstream model and can
 * take the exact request the chosen route's model sends: same wire API, the
 * same tool transport, no feature the fallback lacks, a context window at
 * least as large, the same payer, and the workspace model policy and the
 * turn's residency rules allow it. Otherwise the turn keeps today's behavior.
 * The session's chosen model and the turn's accepted policy never change.
 */

type ResolvedRoute = NonNullable<ReturnType<OpenGeniRuntime["resolveTurnModel"]>>;

/** A turn's route fallback with each route's resolved model, for calls outside the agent run. */
export type TurnModelRouteFallback = {
  fallback: ModelRouteFallback;
  /** Each route's resolved model (client, provider, configured), by provider id. */
  resolved: ReadonlyMap<string, ResolvedRoute>;
};

/** The durable, organization-wide exhaustion store for the worker. */
export function modelRouteExhaustionStore(
  db: Database,
  accountId: string,
): ModelRouteExhaustionStore {
  const cooldownMs = MODEL_ROUTE_EXHAUSTION_COOLDOWN_MS;
  return {
    read: (routeIds) => readModelRouteExhaustions(db, { accountId, routeIds }),
    markExhausted: (routeId, scope) =>
      recordModelRouteExhaustion(db, { accountId, routeId, scope, cooldownMs }),
    claimProbe: (routeId) => claimModelRouteProbe(db, { accountId, routeId, cooldownMs }),
    markRecovered: (routeId) => clearModelRouteExhaustion(db, { accountId, routeId }),
  };
}

/**
 * Only an organization's own API-key routes, billed outside Opengeni credits.
 * A model that declares no credential source or billing (a test or embedder
 * runtime's own model) is never one.
 */
function isOrganizationApiKeyRoute(route: ResolvedRoute): boolean {
  const { credentialSource, billing } = route.configured as Partial<ResolvedRoute["configured"]>;
  return (
    credentialSource?.kind === "organization_connection" &&
    credentialSource.mechanism === "api_key" &&
    billing?.upstreamPayer === "organization" &&
    billing.metering === "external"
  );
}

/**
 * Whether `fallback` can serve the exact requests the turn builds for
 * `primary`. Requests are built once, for the chosen route (tools, tool
 * transport, text verbosity, reasoning summary and effort, image input), so
 * the fallback must accept every feature they carry.
 */
export function routeFallbackServesTurn(input: {
  primary: ResolvedRoute;
  fallback: ResolvedRoute;
  policy: Pick<TurnExecutionPolicyV1, "reasoningEffort" | "latencyMode" | "upstreamModelId">;
  reasoningSummaries: ReasoningSummaries;
}): boolean {
  const { primary, fallback, policy } = input;
  if (primary.provider.api !== fallback.provider.api) return false;
  if (fallback.configured.upstreamModelId !== primary.configured.upstreamModelId) return false;
  // Service-tier wire values are provider-specific.
  if (policy.latencyMode !== "standard") return false;
  if (structuredToolTransportForTurn(primary) && !structuredToolTransportForTurn(fallback)) {
    return false;
  }
  const primaryLazy = lazyToolTransportForTurn(primary);
  if (primaryLazy !== "generic_dispatch" && lazyToolTransportForTurn(fallback) !== primaryLazy) {
    return false;
  }
  if (
    textVerbosityForTurn(primary, policy.upstreamModelId) !== undefined &&
    textVerbosityForTurn(fallback, policy.upstreamModelId) === undefined
  ) {
    return false;
  }
  if (
    reasoningSummaryForTurn(primary, policy.latencyMode, input.reasoningSummaries) !== undefined &&
    reasoningSummaryForTurn(fallback, policy.latencyMode, input.reasoningSummaries) === undefined
  ) {
    return false;
  }
  const primaryReasoning = primary.configured.capabilities.reasoning;
  if (primaryReasoning.runnable && primaryReasoning.efforts.length > 0) {
    const fallbackReasoning = fallback.configured.capabilities.reasoning;
    const effort = policy.reasoningEffort;
    if (
      !fallbackReasoning.runnable ||
      (typeof effort === "string" &&
        primaryReasoning.efforts.includes(effort as never) &&
        !fallbackReasoning.efforts.includes(effort as never))
    ) {
      return false;
    }
  }
  if (primary.configured.hostedWebSearch && !fallback.configured.hostedWebSearch) return false;
  if (modelSupportsImageInputForTurn(primary) && !modelSupportsImageInputForTurn(fallback)) {
    return false;
  }
  const window = (route: ResolvedRoute) =>
    route.configured.effectiveContextWindowTokens ?? route.configured.contextWindowTokens;
  const primaryWindow = window(primary);
  const fallbackWindow = window(fallback);
  if (
    primaryWindow !== undefined &&
    (fallbackWindow === undefined || fallbackWindow < primaryWindow)
  )
    return false;
  return true;
}

/**
 * The turn's route fallback, or null when the turn has none: the turn's route
 * is not an organization API-key route, the organization names no fallback
 * route for it, or no named route can serve the turn (see
 * {@link routeFallbackServesTurn}).
 */
export async function prepareTurnModelRouteFallback(input: {
  db: Database;
  runtime: Pick<OpenGeniRuntime, "resolveTurnModel">;
  /** The turn's capability settings (residency narrowed, organization routes overlaid). */
  settings: Settings;
  accountId: string;
  workspaceId: string;
  policy: TurnExecutionPolicyV1;
  resolvedModel: ReturnType<OpenGeniRuntime["resolveTurnModel"]>;
  workspaceModelPolicy: Parameters<typeof evaluateWorkspaceModelPolicy>[0] | null | undefined;
  readFallbackOrder?: typeof readEffectiveModelFallbackOrder;
  store?: ModelRouteExhaustionStore;
  onStoreError?: (error: unknown) => void;
}): Promise<TurnModelRouteFallback | null> {
  const primary = input.resolvedModel;
  if (!primary || !isOrganizationApiKeyRoute(primary)) return null;
  if (primary.configured.id !== input.policy.productModelId) return null;
  // A setup-key ceiling binds the turn to its own credential.
  if (input.policy.credentialRestriction !== undefined) return null;
  const order = await (input.readFallbackOrder ?? readEffectiveModelFallbackOrder)(input.db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
  });
  const routeIds = modelRouteFallbacksFor({ fallbackOrder: order }, primary.provider.id);
  if (routeIds.length === 0) return null;
  const models = configuredModels(input.settings);
  const resolved = new Map<string, ResolvedRoute>([[primary.provider.id, primary]]);
  const routes: [ModelRoute, ...ModelRoute[]] = [
    {
      providerId: primary.provider.id,
      productModelId: primary.configured.id,
      upstreamModelId: primary.configured.upstreamModelId,
    },
  ];
  for (const routeId of routeIds) {
    const candidate = models.find(
      (model) =>
        model.providerId === routeId &&
        model.upstreamModelId === primary.configured.upstreamModelId,
    );
    if (!candidate) continue;
    let fallback: ResolvedRoute | null;
    try {
      // Refuses a route the turn's residency rules forbid.
      fallback = input.runtime.resolveTurnModel(input.settings, candidate.id);
      assertTurnModelInferenceResidency({
        settings: input.settings,
        resolvedModel: fallback,
        productModelId: candidate.id,
      });
    } catch {
      continue;
    }
    if (!fallback || fallback.provider.id !== routeId) continue;
    if (!isOrganizationApiKeyRoute(fallback)) continue;
    if (
      !routeFallbackServesTurn({
        primary,
        fallback,
        policy: input.policy,
        reasoningSummaries: input.settings.reasoningSummaries,
      })
    ) {
      continue;
    }
    if (input.workspaceModelPolicy) {
      const verdict = evaluateWorkspaceModelPolicy(input.workspaceModelPolicy, {
        providerId: fallback.provider.id,
        modelId: fallback.configured.id,
        chargesCredits: modelSpendsCredits(input.settings, fallback.configured),
        predecessorModelIds: () =>
          policyPredecessorIdsForModel(input.settings, fallback.configured.id),
      });
      if (!verdict.allowed) continue;
    }
    resolved.set(fallback.provider.id, fallback);
    routes.push({
      providerId: fallback.provider.id,
      productModelId: fallback.configured.id,
      upstreamModelId: fallback.configured.upstreamModelId,
    });
  }
  if (routes.length < 2) return null;
  return {
    fallback: new ModelRouteFallback({
      routes,
      store: input.store ?? modelRouteExhaustionStore(input.db, input.accountId),
      ...(input.onStoreError ? { onStoreError: input.onStoreError } : {}),
    }),
    resolved,
  };
}

/** The resolved model of a route of the turn's fallback (the turn's own model for the primary). */
export function resolvedModelForRoute(
  routeFallback: TurnModelRouteFallback,
  route: ModelRoute,
): ResolvedRoute {
  const resolved = routeFallback.resolved.get(route.providerId);
  if (!resolved) throw new Error(`Route ${route.providerId} is not part of the turn's fallback`);
  return resolved;
}

/**
 * The execution policy of a title admitted to its own workflow on `route`:
 * the turn's policy itself on the chosen route, otherwise the same choices
 * (reasoning, speed, sources) resolved from the catalog for the fallback
 * route, so the title is sent, priced and settled on that route end to end.
 * Null when the catalog no longer offers the route; the title then keeps the
 * turn's route.
 */
export function titlePolicyForRoute(
  settings: Settings,
  policy: TurnExecutionPolicyV1,
  route: ModelRoute,
): TurnExecutionPolicyV1 | null {
  if (route.productModelId === policy.productModelId) return policy;
  try {
    const routed = resolveTurnExecutionPolicyV1(settings, {
      modelId: route.productModelId,
      requestedModelId: policy.requestedModelId === null ? null : route.productModelId,
      modelSource: policy.modelSource,
      reasoningEffort: policy.reasoningEffort,
      reasoningSource: policy.reasoningSource,
      latencyMode: policy.latencyMode,
      latencyModeSource: policy.latencyModeSource,
    });
    return routed.providerId === route.providerId &&
      routed.upstreamModelId === route.upstreamModelId
      ? routed
      : null;
  } catch {
    return null;
  }
}
