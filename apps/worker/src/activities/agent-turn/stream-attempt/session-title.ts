import { environmentsEncryptionKeyBytes, serviceTierForLatencyMode } from "@opengeni/config";
import { type TurnExecutionPolicyV1, modelCallProcessingResidency } from "@opengeni/contracts";
import { updateSessionTitleWithEvent } from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import type { GeneratedSessionTitle } from "@opengeni/runtime";
import { admitIndependentSessionTitle } from "../../independent-session-title";
import { safeErrorDiagnostic } from "../errors/diagnostics";
import { resolvedModelForRoute, titlePolicyForRoute } from "../model-route-fallback";
import { processSessionTitleModelUsageEvent } from "../model-usage/auxiliary-calls";
import { servedRouteProcessingResidency } from "../model-usage/settlement";
import {
  sessionTitleGenerationOptions,
  sessionTitleRoute,
  startParallelSessionTitleGeneration,
} from "../session-title";
import { placedSubscriptionCore } from "../subscription-core-placed";
import { subscriptionCoreTurnOf } from "../turn-context";
import type { TurnStream } from "./turn-stream";

export function startRoutedTitle(run: TurnStream) {
  if (!run.routedTitle) return;
  run.independentTitleAdmission = run.routedTitle();
  run.routedTitle = null;
}

async function persistParallelSessionTitle(
  run: TurnStream,
  generated: GeneratedSessionTitle | null,
): Promise<void> {
  const {
    input,
    settings,
    db,
    bus,
    observability,
    billingState,
    eventing,
    providerTurn,
    leases,
    emittedModelUsageSourceKeys,
    modelUsageDispatchId,
    turn,
    resolvedModel,
  } = run.deps;

  if (!generated) {
    // A cancelled title may have received a complete provider response before
    // its result was discarded. Checkpoint only that positive observation;
    // pending or unknown requests keep their replay fence.
    await subscriptionCoreTurnOf(providerTurn)?.titleRequests?.checkpoint();
    return;
  }

  if (generated.usage) {
    await processSessionTitleModelUsageEvent({
      usage: generated.usage,
      creditPolicyRevision: run.titleCreditPolicyRevision,
      state: run.sessionTitleUsageState,
      dispatchId: modelUsageDispatchId,
      settings,
      db,
      observability,
      publish: eventing.publish,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: run.activeTurnId,
      turnAttemptId: input.attemptId,
      provider: (run.titleServingRoute ?? resolvedModel)?.provider.id ?? settings.openaiProvider,
      providerApi: (run.titleServingRoute ?? resolvedModel)?.provider.api ?? "responses",
      model:
        run.titleServingRoute?.configured.id ??
        run.titleUsageModelId ??
        resolvedModel?.configured.id ??
        turn.model,
      externallyBilled: billingState.isExternallyBilledTurn,
      chargesOpenGeniCredits: billingState.chargesOpenGeniCredits,
      countsTowardTokenCap: billingState.countsTowardTokenCap,
      ...(billingState.isByokTurn !== undefined ? { byok: billingState.isByokTurn } : {}),
      servingCredentialId: providerTurn.effectiveCodexCredentialId,
      priorSessionCredentialId: providerTurn.priorSessionCodexCredentialId,
      subscriptionConnectionId: subscriptionCoreTurnOf(providerTurn)?.connectionId ?? null,
      emittedSourceKeys: emittedModelUsageSourceKeys,
      renewLease: () => leases.renewServing("model_usage"),
      leaseLost: leases.servingLost,
      leaseLostMessage: "Provider credential lease expired during session title generation",
      // The title's own route; a title whose route was never resolved is
      // unknown, never the turn's residency.
      processingResidency: run.titleServingRoute
        ? servedRouteProcessingResidency(
            settings,
            run.titleServingRoute,
            run.titleServingRoute.configured.id,
          )
        : (run.titleProcessingResidency ?? modelCallProcessingResidency(null)),
    });
  }
  if (!generated.title) {
    await subscriptionCoreTurnOf(providerTurn)?.titleRequests?.checkpoint();
    return;
  }

  try {
    const result = await updateSessionTitleWithEvent(db, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      title: generated.title,
      source: "agent",
    });
    await subscriptionCoreTurnOf(providerTurn)?.titleRequests?.checkpoint();
    if (result.events.length > 0) {
      await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, result.events);
    }
  } catch (error) {
    observability.warn("parallel session title persistence failed", {
      ...safeErrorDiagnostic(error),
      errorClass: "ParallelSessionTitlePersistenceError",
      errorCode: "parallel_session_title_persistence_failed",
      origin: "worker",
    });
  }
}

export async function finishParallelSessionTitle(run: TurnStream): Promise<void> {
  // A dispatched request may have ended without ever producing output.
  startRoutedTitle(run);
  await run.independentTitleAdmission;
  if (run.parallelSessionTitleFinished) return;
  run.parallelSessionTitleFinished = true;
  await run.parallelSessionTitle?.finish();
}

export async function cancelParallelSessionTitle(run: TurnStream): Promise<void> {
  startRoutedTitle(run);
  await run.independentTitleAdmission;
  if (run.parallelSessionTitleFinished) return;
  run.parallelSessionTitleFinished = true;
  await run.parallelSessionTitle?.cancel();
}

/** Starts the chat's title alongside the first model request, in this process or as its own workflow. */
export function startSessionTitle(run: TurnStream): void {
  const {
    input,
    settings,
    db,
    runtime,
    observability,
    startSessionTitleWorkflow,
    runtimeCancellationSignal,
    attempt,
    billingState,
    providerTurn,
    withSessionTitleProviderRequestContext,
    turnExecutionPolicy,
    resolvedModel,
    runSettings,
    sessionTitlePrompt,
    sessionTitleInstructions,
  } = run.deps;
  run.titleCreditPolicyRevision = run.creditPolicyRevision;
  const turnTitleRoute = sessionTitleRoute({
    resolvedModel,
    modelName: turnExecutionPolicy.upstreamModelId,
    resolveTurnModel: (modelId) => runtime.resolveTurnModel(runSettings, modelId),
  });
  // A title on the turn's own route follows the turn's route fallback: an
  // in-process title moves to the next route when the provider refuses
  // it, and a title admitted to its own workflow runs on the first route
  // not known to be exhausted, under that route's policy. That route is
  // frozen at admission, so wait for the first response on a switchable
  // route: even a route with no previous exhaustion may refuse the request.
  const titleRouteFallback =
    run.modelRouteFallback && turnTitleRoute.usageModelId === null ? run.modelRouteFallback : null;
  const titleRunsIndependently = Boolean(
    startSessionTitleWorkflow &&
    turnTitleRoute.resolvedModel &&
    environmentsEncryptionKeyBytes(runSettings),
  );
  const independentTitleRoute = async (): Promise<{
    route: typeof turnTitleRoute;
    policy: TurnExecutionPolicyV1;
  }> => {
    if (!titleRouteFallback) return { route: turnTitleRoute, policy: turnExecutionPolicy };
    const preferred = await titleRouteFallback.fallback.preferredRoute({
      signal: runtimeCancellationSignal,
    });
    const routedPolicy = titlePolicyForRoute(runSettings, turnExecutionPolicy, preferred);
    if (!routedPolicy || routedPolicy === turnExecutionPolicy) {
      return { route: turnTitleRoute, policy: turnExecutionPolicy };
    }
    return {
      route: {
        resolvedModel: resolvedModelForRoute(titleRouteFallback, preferred),
        modelName: preferred.upstreamModelId,
        usageModelId: null,
      },
      policy: routedPolicy,
    };
  };
  // The title inherits the turn's speed only where its model offers it (a
  // smaller title model may lack the turn's Ultrafast tier).
  const titleServiceTier = (route: typeof turnTitleRoute) =>
    route.resolvedModel?.configured.capabilities.latencyModes.some(
      (mode) => mode.id === turnExecutionPolicy.latencyMode && mode.runnable,
    )
      ? serviceTierForLatencyMode(turnExecutionPolicy.providerId, turnExecutionPolicy.latencyMode)
      : undefined;
  // The in-process title is sent on the turn's own title route (moving
  // with the turn's fallback when refused); only an independent title is
  // routed ahead of time.
  const titleRoute = turnTitleRoute;
  const serviceTier = titleServiceTier(titleRoute);
  run.titleUsageModelId = titleRoute.usageModelId;
  run.titleProcessingResidency = servedRouteProcessingResidency(
    settings,
    titleRoute.resolvedModel,
    titleRoute.usageModelId ?? turnExecutionPolicy.productModelId,
  );
  if (startSessionTitleWorkflow && titleRunsIndependently) {
    const admit = () =>
      (async () => {
        const { route: admittedRoute, policy: admittedPolicy } = await independentTitleRoute();
        const admittedServiceTier = titleServiceTier(admittedRoute);
        const subscription = placedSubscriptionCore(providerTurn);
        await admitIndependentSessionTitle({
          db,
          settings: runSettings,
          start: startSessionTitleWorkflow,
          observability,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: run.activeTurnId,
          attemptId: input.attemptId,
          executionGeneration: attempt.executionGeneration!,
          route: admittedRoute,
          policy: admittedPolicy,
          prompt: sessionTitlePrompt,
          titleInstructions: sessionTitleInstructions,
          subscriptionConnectionId: subscription?.core.connectionId ?? null,
          subscriptionProvider: subscription?.provider.id ?? null,
          expectedTitle: run.deps.sessionTitleExpectedCurrent ?? { title: null, source: null },
          creditPolicyRevision: run.titleCreditPolicyRevision,
          externallyBilled: billingState.isExternallyBilledTurn,
          chargesOpenGeniCredits: billingState.chargesOpenGeniCredits,
          countsTowardTokenCap: billingState.countsTowardTokenCap,
          ...(billingState.isByokTurn !== undefined ? { byok: billingState.isByokTurn } : {}),
          ...(admittedServiceTier ? { serviceTier: admittedServiceTier } : {}),
        });
      })().catch((error) => {
        observability.warn("Independent session title admission failed", {
          errorClass: error instanceof Error ? error.name : "UnknownError",
        });
      });
    run.onTitleDispatch = () => {
      run.onTitleDispatch = null;
      if (titleRouteFallback) run.routedTitle = admit;
      else run.independentTitleAdmission = admit();
    };
  } else {
    run.parallelSessionTitle = startParallelSessionTitleGeneration({
      signal: runtimeCancellationSignal,
      onFinish: (generated) => persistParallelSessionTitle(run, generated),
      generate: async (signal) => {
        const generateOn = (titleModel: typeof resolvedModel, modelName: string) =>
          runtime.generateSessionTitle!(
            runSettings,
            sessionTitlePrompt,
            sessionTitleGenerationOptions({
              resolvedModel: titleModel,
              modelName,
              serviceTier,
              titleInstructions: sessionTitleInstructions,
              signal,
            }),
          );
        return await withSessionTitleProviderRequestContext(() =>
          titleRouteFallback
            ? titleRouteFallback.fallback.call(
                (route) =>
                  generateOn(
                    resolvedModelForRoute(titleRouteFallback, route),
                    route.upstreamModelId,
                  ),
                (route) => {
                  run.titleServingRoute =
                    route.providerId === resolvedModel?.provider.id
                      ? null
                      : resolvedModelForRoute(titleRouteFallback, route);
                },
              )
            : generateOn(titleRoute.resolvedModel, titleRoute.modelName),
        );
      },
      onError: (error) => {
        observability.warn("parallel session title generation failed", {
          ...safeErrorDiagnostic(error),
          errorClass: "ParallelSessionTitleGenerationError",
          errorCode: "parallel_session_title_generation_failed",
          origin: "worker",
        });
      },
    });
  }
}
