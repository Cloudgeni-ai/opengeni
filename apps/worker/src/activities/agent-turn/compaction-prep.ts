import {
  ensureRunAllowedBetweenModelCalls,
  ensureSessionUsageLimitAllowsBetweenModelCalls,
} from "./admission";
import {
  ACTIVE_SESSION_HISTORY_COMPACTION_RATIO,
  hasPendingSteerAfterContextCompaction,
  readSessionPromptEpoch,
  sessionCompactionRequestTrigger,
  sessionHasToolRouterHistory,
  type SessionAgentPrompt,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import type { PromptEpochBinding } from "./prompt-epoch";
import type { TurnStartReads } from "./turn-start-reads";
import {
  appendSessionInstructions,
  appendWorkspaceMemory,
  agentInstructionsLayerContent,
  agentPromptResourcesFor,
  composeAgentInstructions,
  inspectPersistentAgentInstructions,
  requestRemoteCompactionV2,
  preparedCompactionRequest,
  takeWithheldCompactionInput,
  withPromptCacheFingerprintObserver,
  createAnthropicCompactionSizer,
  queuePreparedCompaction,
  compactionThresholdTokens,
  CompactionNeededError,
  compactionProviderRejection,
  estimateSerializedValueTokens,
  compactionSummaryOutputTokens,
  providerRequestImageLimit,
  withBedrockCaller,
  type ModelResponseUsage,
  type SummarizeForCompactionRouteOptions,
} from "@opengeni/runtime";
import { promptEpochModelKey, type PromptCacheRequestFingerprint } from "@opengeni/contracts";
import {
  type ModelProviderApi,
  type ModelProviderWireProfile,
  type Settings,
} from "@opengeni/config";
import { maybeCompactContext, settleFailedContextCompactionLandmark } from "../context-compaction";
import type { CompactionSummarizer, RemoteCompactionV2Requester } from "../context-compaction";
import {
  isContextCompactionInterruption,
  settleContextCompactionInterruption,
} from "./compaction-interruption";
import { TurnAttemptFencedError } from "../turn-attempt-fenced";
import type {
  TurnActivityServices as ActivityServices,
  RunAgentTurnInput,
  RunAgentTurnResult,
} from "../types";
import {
  recordContextCompaction,
  recordContextCompactionStarted,
} from "../../observability-metrics/compaction";
import { createTurnCredentialLeases } from "./credential-leases";
import { createTurnMediaArtifacts } from "./media-artifacts";
import { type SessionEvent } from "@opengeni/contracts";
import { sessionStartedUnattended } from "./unattended";

import { promptCacheKeyForTurn } from "./prompt-cache-key";
import { safeErrorDiagnostic } from "./errors/diagnostics";
import {
  compactionFailureProviderMessage,
  compactionFailureTurnEventPayload,
  isCompactionSummaryFailure,
} from "./errors/compaction";
import { shouldRecoverCompactionProviderFailure } from "./errors/compaction-recovery";
import {
  createCompactionModelUsageEventState,
  processCompactionModelUsageEvent,
} from "./model-usage/auxiliary-calls";
import { servedRouteProcessingResidency } from "./model-usage/settlement";
import { waitForTurnOperation } from "./sandbox-provision";
import { recordProviderRecoveryOutcome } from "./provider-recovery-metrics";

import type { ClaimTurnOk } from "./claim";
import type { GovernanceModelOk } from "./governance-model";
import { resolvedModelForRoute } from "./model-route-fallback";
import type {
  AttemptIdentityState,
  BillingState,
  ClaimedResult,
  EventingState,
  ProviderTurnState,
  TurnControlState,
} from "./turn-context";
import { settleAnsweredWithNextSubscriptionRequest } from "./subscription-core-placed";
import { subscriptionCoreTurnOf } from "./turn-context";

export type RemoteCompactionPrefix = {
  agent: ReturnType<ActivityServices["runtime"]["buildAgent"]> | null;
};

/**
 * Portable compaction waits for the ordinary request this agent prepares
 * (tools, instructions and settings) and summarizes on exactly that prefix, so
 * the checkpoint call reads the warm prompt cache instead of rewriting the
 * whole conversation. Every wire API carries it: Responses and Anthropic
 * Messages through their own checkpoint requests, Chat Completions (Gemini
 * through Antigravity, workspace and organization endpoints, other chat
 * providers) through the route's own chat model. A route that does not cache
 * prefixes pays nothing extra for it beyond the tool declarations. Only a turn
 * without a registry route (the legacy built-in fallback) keeps the standalone
 * summary request.
 */
export function portableCompactionUsesPreparedPrefix(api: ModelProviderApi | undefined): boolean {
  return api === "responses" || api === "anthropic-messages" || api === "chat";
}

/**
 * Image count at which a request compacts first: the same share of the
 * provider's per-request image ceiling as the stored-history trigger uses of
 * the materialization guard. Null when the route's ceiling is unknown. A turn
 * without a registry model uses the built-in OpenAI or Azure Responses route.
 */
export function requestImageCompactionThreshold(
  provider: { api: ModelProviderApi; wireProfile: ModelProviderWireProfile } | null | undefined,
  settings: Pick<Settings, "openaiProvider" | "contextWindowTokens">,
): number | null {
  const limit = providerRequestImageLimit(
    provider ?? {
      api: "responses",
      wireProfile: settings.openaiProvider === "azure" ? "azure-openai" : "openai",
    },
    settings.contextWindowTokens,
  );
  return limit === null
    ? null
    : Math.max(1, Math.floor(limit * ACTIVE_SESSION_HISTORY_COMPACTION_RATIO));
}

export type CompactionPrepDeps = {
  input: RunAgentTurnInput;
  settings: Settings;
  db: ActivityServices["db"];
  entitlements?: ActivityServices["entitlements"];
  bus: ActivityServices["bus"];
  observability: ActivityServices["observability"];
  cancellationSignal: AbortSignal | undefined;
  control: TurnControlState;
  attempt: AttemptIdentityState;
  billingState: BillingState;
  eventing: EventingState & {
    publish: NonNullable<EventingState["publish"]>;
    settle: NonNullable<EventingState["settle"]>;
  };
  providerTurn: ProviderTurnState;
  leases: ReturnType<typeof createTurnCredentialLeases>;
  media: ReturnType<typeof createTurnMediaArtifacts>;
  claimedResult: ClaimedResult;
  claimedModelUsageSourceKeys: Set<string>;
  emittedModelUsageSourceKeys: Set<string>;
  modelUsageDispatchId: string;
  turn: ClaimTurnOk["turn"];
  session: ClaimTurnOk["session"];
  /**
   * The agent revision in this chat's system prompt, read once per attempt;
   * null for chats not bound to an agent revision.
   */
  agentPrompt: SessionAgentPrompt | null;
  turnExecutionPolicy: ClaimTurnOk["turnExecutionPolicy"];
  portableModelSwitchPending?: ClaimTurnOk["portableModelSwitchPending"];
  resolvedModel: GovernanceModelOk["resolvedModel"];
  /** The turn's route fallback; the summarizer follows it like the agent's requests. */
  modelRouteFallback?: GovernanceModelOk["modelRouteFallback"];
  workspaceAgentInstructions: GovernanceModelOk["workspaceAgentInstructions"];
  workspaceAgentIdentity: GovernanceModelOk["workspaceAgentIdentity"];
  structuredWorkspacePolicyActive: GovernanceModelOk["structuredWorkspacePolicyActive"];
  workspaceMemory: GovernanceModelOk["workspaceMemory"];
  lazyToolTransport: GovernanceModelOk["lazyToolTransport"];
  rigVersion: GovernanceModelOk["rigVersion"];
  rigName: GovernanceModelOk["rigName"];
  compactionModelHistoryProjector: GovernanceModelOk["compactionModelHistoryProjector"];
  summarizeContextForCompaction: ActivityServices["summarizeContextForCompaction"];
  withProviderRequestContext: <T>(fn: () => Promise<T>) => Promise<T>;
  withCodexRemoteCompaction: <T>(fn: () => Promise<T>) => Promise<T>;
};

export type CompactionPrepOk = {
  promptCacheKey: string | undefined;
  remotePrefix: RemoteCompactionPrefix;
  remoteCompactionRequester: RemoteCompactionV2Requester | undefined;
  publishCompactionLiveEvents: (events: SessionEvent[]) => Promise<void>;
  publishCompactionOutcomeEvents: (events: SessionEvent[]) => Promise<void>;
  compactionModeOptions: NonNullable<Parameters<typeof maybeCompactContext>[5]>;
  compactionOnlyTurn: boolean;
  compactionSummarizerFor: (systemInstructions?: string) => CompactionSummarizer;
  settleDeferredSteerAfterCompaction: () => Promise<RunAgentTurnResult | null>;
};

export type CompactionPrepOutcome = { exit: RunAgentTurnResult } | { ok: CompactionPrepOk };

export type PostAgentCompactionDeps = CompactionPrepDeps & {
  remotePrefix: RemoteCompactionPrefix;
  remoteCompactionRequester: CompactionPrepOk["remoteCompactionRequester"];
  publishCompactionLiveEvents: CompactionPrepOk["publishCompactionLiveEvents"];
  publishCompactionOutcomeEvents: CompactionPrepOk["publishCompactionOutcomeEvents"];
  compactionModeOptions: CompactionPrepOk["compactionModeOptions"];
  compactionOnlyTurn: boolean;
  compactionSummarizerFor: CompactionPrepOk["compactionSummarizerFor"];
  settleDeferredSteerAfterCompaction: CompactionPrepOk["settleDeferredSteerAfterCompaction"];
  agent: ReturnType<ActivityServices["runtime"]["buildAgent"]>;
  /** The session's prompt epoch, whose system prompt a summarizer request repeats. */
  promptEpoch?: PromptEpochBinding;
  compactionRequest: TurnStartReads["compactionRequest"];
};

export type PostAgentCompactionOk = {
  compactSummarizer: ReturnType<CompactionPrepOk["compactionSummarizerFor"]>;
};

export type PostAgentCompactionOutcome =
  | { exit: RunAgentTurnResult }
  | { ok: PostAgentCompactionOk };

/**
 * System instructions for the standalone compaction request, which only a turn
 * without a registry route still sends.
 * A session with an agent configuration uses the same modular composer and
 * capability-based module selection as its turns (without a tool surface, so
 * the media guidance stays); a legacy session keeps the historical
 * persona + CORE + session + memory string byte-for-byte. Like a turn, it
 * carries no workspace governance: governance is a durable history item the
 * summarized history already contains. An agent chat adds the instructions of
 * the agent revision in its system prompt, as its turns do.
 */
export function standaloneCompactionInstructions(input: {
  settings: Settings;
  session: Pick<ClaimTurnOk["session"], "agent" | "instructions" | "resources"> &
    Partial<Pick<ClaimTurnOk["session"], "metadata">>;
  workspaceAgentInstructions: string | null | undefined;
  workspaceAgentIdentity: string | null;
  structuredWorkspacePolicyActive: boolean;
  workspaceMemory: string | null | undefined;
  rig: { name: string; version: number } | undefined;
  /** The turn's search-router transport and router history: without them the
   * composer would assume no router and leave out Tool discovery. */
  lazyToolTransport?: GovernanceModelOk["lazyToolTransport"];
  toolRouterInHistory?: boolean;
  /** The agent revision's instructions in the chat's system prompt, if any. */
  agentInstructions?: string | null | undefined;
}): string {
  // The instructions the chat started with, as the turn composes them.
  const unattended = sessionStartedUnattended({ metadata: input.session.metadata ?? {} });
  if (input.session.agent) {
    return inspectPersistentAgentInstructions(input.settings, {
      agentConfig: input.session.agent,
      ...(input.workspaceAgentIdentity
        ? { workspaceAgentIdentity: input.workspaceAgentIdentity }
        : {}),
      ...(input.workspaceMemory ? { workspaceMemory: input.workspaceMemory } : {}),
      ...(input.session.instructions ? { sessionInstructions: input.session.instructions } : {}),
      ...(input.agentInstructions ? { agentInstructions: input.agentInstructions } : {}),
      ...(input.rig ? { rig: input.rig } : {}),
      ...(input.lazyToolTransport ? { lazyToolTransport: input.lazyToolTransport } : {}),
      ...(input.toolRouterInHistory ? { toolRouterInHistory: true } : {}),
      agentPromptResources: agentPromptResourcesFor(input.settings, input.session.resources, {
        ...(input.rig ? { rig: input.rig } : {}),
        ...(unattended ? { unattended: true } : {}),
      }),
    }).composed;
  }
  const personaAndCore = composeAgentInstructions(
    input.structuredWorkspacePolicyActive
      ? input.settings.agentInstructionsTemplate
      : (input.workspaceAgentInstructions ?? input.settings.agentInstructionsTemplate),
    undefined,
    input.rig,
    unattended ? { unattended: true } : undefined,
  );
  // As in the turn, the agent layer follows the persona as its own section,
  // and the text after it starts a new paragraph.
  const agentLayer = agentInstructionsLayerContent(input.agentInstructions ?? undefined);
  if (agentLayer) {
    const sessionText = input.session.instructions?.trim();
    return appendWorkspaceMemory(
      `${personaAndCore}\n\n${agentLayer}${sessionText ? `\n\n${sessionText}` : ""}`,
      input.workspaceMemory ?? undefined,
    );
  }
  return appendWorkspaceMemory(
    appendSessionInstructions(personaAndCore, input.session.instructions ?? undefined),
    input.workspaceMemory ?? undefined,
  );
}

export async function prepareCompaction(deps: CompactionPrepDeps): Promise<CompactionPrepOutcome> {
  const {
    input,
    settings,
    db,
    bus,
    observability,
    cancellationSignal,
    control,
    attempt,
    billingState,
    eventing,
    providerTurn,
    leases,
    media,
    claimedResult,
    claimedModelUsageSourceKeys,
    emittedModelUsageSourceKeys,
    modelUsageDispatchId,
    turn,
    session,
    agentPrompt,
    turnExecutionPolicy,
    resolvedModel,
    workspaceAgentInstructions,
    workspaceAgentIdentity,
    structuredWorkspacePolicyActive,
    workspaceMemory,
    lazyToolTransport,
    rigVersion,
    rigName,
    compactionModelHistoryProjector,
    summarizeContextForCompaction,
    withProviderRequestContext,
    withCodexRemoteCompaction,
  } = deps;
  const modelRouteFallback = deps.modelRouteFallback ?? null;

  const remotePrefix: RemoteCompactionPrefix = {
    agent: null,
  };
  const portableNeedsAgentPrefix =
    portableCompactionUsesPreparedPrefix(resolvedModel?.provider.api) &&
    !(billingState.isCodexTurn && session.codexCompactionMode === "remote_v2");
  const preparedPortableRequest = () => {
    if (!remotePrefix.agent) throw new Error("Compaction agent is unavailable");
    return preparedCompactionRequest(remotePrefix.agent);
  };

  const promptCacheKey = promptCacheKeyForTurn({
    settings,
    resolvedModel,
    upstreamModelId: turnExecutionPolicy.upstreamModelId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
  });
  const compactionUsageState = createCompactionModelUsageEventState(claimedModelUsageSourceKeys);
  // The summarizer runs on the turn's route (or the built-in fallback for it),
  // or on the route that served it under the turn's route fallback.
  const compactionProcessingResidency = (route: typeof resolvedModel) =>
    servedRouteProcessingResidency(
      settings,
      route,
      route?.configured.id ?? turnExecutionPolicy.productModelId,
    );
  let compactionCreditPolicyRevision: number | undefined;
  // Wire fingerprint of the latest compaction request; its usage callback runs
  // after that request's response, before the next compaction request.
  let latestCompactionPromptCacheRequest: Promise<PromptCacheRequestFingerprint | null> | null =
    null;
  const observeCompactionRequests = <T>(callback: () => T): T =>
    withPromptCacheFingerprintObserver((fingerprint) => {
      latestCompactionPromptCacheRequest = fingerprint;
    }, callback);
  /** Usage of one summarizer response, recorded and priced on the route that served it. */
  const recordCompactionUsage = async (
    usage: ModelResponseUsage,
    servedBy: typeof resolvedModel = resolvedModel,
  ) => {
    await processCompactionModelUsageEvent({
      usage,
      creditPolicyRevision: compactionCreditPolicyRevision,
      state: compactionUsageState,
      dispatchId: modelUsageDispatchId,
      settings,
      db,
      observability,
      publish: eventing.publish,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: turn.id,
      provider: servedBy?.provider.id ?? settings.openaiProvider,
      providerApi: servedBy?.provider.api ?? "responses",
      model: servedBy?.configured.id ?? turn.model,
      externallyBilled: billingState.isExternallyBilledTurn,
      chargesOpenGeniCredits: billingState.chargesOpenGeniCredits,
      countsTowardTokenCap: billingState.countsTowardTokenCap,
      ...(billingState.isByokTurn !== undefined ? { byok: billingState.isByokTurn } : {}),
      turnAttemptId: input.attemptId,
      subscriptionConnectionId: subscriptionCoreTurnOf(providerTurn)?.connectionId ?? null,
      emittedSourceKeys: emittedModelUsageSourceKeys,
      renewLease: () => leases.renewServing("model_usage"),
      leaseLost: leases.servingLost,
      leaseLostMessage: "Provider credential lease expired during context compaction",
      contextContributions: eventing.companyBrainContextContributions,
      promptCacheRequest: () => {
        const request = latestCompactionPromptCacheRequest;
        latestCompactionPromptCacheRequest = null;
        return request;
      },
      processingResidency: compactionProcessingResidency(servedBy),
    });
  };
  const compactionSummarizerFor = (systemInstructions?: string): CompactionSummarizer => {
    // The route's wire API and, when the checkpoint summarizes on the agent's
    // prepared prefix, that prefix. A Chat Completions route also sends the
    // checkpoint through its own model, so it serializes as the ordinary
    // requests do.
    const routeOptions = (
      route: NonNullable<typeof resolvedModel>,
    ): SummarizeForCompactionRouteOptions => {
      const api = route.provider.api;
      if (api === "chat") {
        return portableNeedsAgentPrefix
          ? { api, preparedRequest: preparedPortableRequest(), routeModel: route.model }
          : { api };
      }
      return portableNeedsAgentPrefix
        ? { api, preparedRequest: preparedPortableRequest() }
        : { api };
    };
    const summarizeOnRoute = (
      route: NonNullable<typeof resolvedModel>,
      s: Settings,
      m: Array<Record<string, unknown>>,
    ) =>
      summarizeContextForCompaction(s, m, {
        client: route.client,
        provider: route.provider,
        model: turnExecutionPolicy.upstreamModelId,
        ...(route.configured.claudeProfile
          ? { claudeProfile: route.configured.claudeProfile }
          : {}),
        maxOutputTokens: compactionSummaryOutputTokens(s.contextWindowTokens),
        ...(cancellationSignal ? { signal: cancellationSignal } : {}),
        // Each answer is only input to the next request: history is unchanged
        // until the finished summary replaces it, so a lost attempt starts the
        // whole checkpoint again and has nothing to replay.
        onAnswer: () => settleAnsweredWithNextSubscriptionRequest(providerTurn),
        onUsage: (usage) => recordCompactionUsage(usage, route),
        ...(systemInstructions ? { systemInstructions } : {}),
        ...(promptCacheKey ? { promptCacheKey } : {}),
        ...routeOptions(route),
      });
    const summarizeModel: CompactionSummarizer = resolvedModel
      ? (s: Settings, m: Array<Record<string, unknown>>) =>
          withProviderRequestContext(() =>
            observeCompactionRequests(() =>
              modelRouteFallback
                ? // The same request on the next route when the provider refuses
                  // because the route's account is exhausted (see the turn's
                  // route fallback); the summary itself is unchanged.
                  modelRouteFallback.fallback.call((route) =>
                    summarizeOnRoute(resolvedModelForRoute(modelRouteFallback, route), s, m),
                  )
                : summarizeOnRoute(resolvedModel, s, m),
            ),
          )
      : (s: Settings, m: Array<Record<string, unknown>>) =>
          withBedrockCaller(turn.initiatingHumanSubjectId, () =>
            observeCompactionRequests(() =>
              summarizeContextForCompaction(s, m, {
                model: turnExecutionPolicy.upstreamModelId,
                maxOutputTokens: compactionSummaryOutputTokens(s.contextWindowTokens),
                ...(cancellationSignal ? { signal: cancellationSignal } : {}),
                onUsage: recordCompactionUsage,
                ...(systemInstructions ? { systemInstructions } : {}),
                ...(promptCacheKey ? { promptCacheKey } : {}),
              }),
            ),
          );
    const summarize: CompactionSummarizer = async (s, m) => {
      compactionCreditPolicyRevision = await ensureRunAllowedBetweenModelCalls({
        settings: s,
        db,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        modelId: resolvedModel?.configured.id ?? turn.model,
        isExternallyBilledTurn: billingState.isExternallyBilledTurn,
        chargesOpenGeniCredits: billingState.chargesOpenGeniCredits,
        countsTowardTokenCap: billingState.countsTowardTokenCap,
        initiatingHumanSubjectId: turn.initiatingHumanSubjectId,
        entitlements: deps.entitlements,
        sessionId: input.sessionId,
        ...(billingState.isByokTurn ? { byok: true } : {}),
        ...(billingState.isOwnSubscriptionTurn ? { ownSubscription: true } : {}),
        ...(billingState.billingOrigin ? { billingOrigin: billingState.billingOrigin } : {}),
      });
      return await summarizeModel(s, m);
    };
    summarize.estimatePrefixTokens = () => {
      const prepared = portableNeedsAgentPrefix ? preparedPortableRequest() : null;
      return (
        estimateSerializedValueTokens(prepared?.systemInstructions ?? systemInstructions ?? "") +
        (prepared ? estimateSerializedValueTokens(prepared.tools) : 0)
      );
    };
    if (resolvedModel?.provider.api === "anthropic-messages") {
      const measure = createAnthropicCompactionSizer(
        resolvedModel.provider,
        turnExecutionPolicy.upstreamModelId,
        resolvedModel.configured.claudeProfile,
      );
      summarize.measureInputBytes = (s, items) =>
        measure(items, {
          maxOutputTokens: compactionSummaryOutputTokens(s.contextWindowTokens),
          ...(systemInstructions ? { systemInstructions } : {}),
          ...(promptCacheKey ? { promptCacheKey } : {}),
          ...(cancellationSignal ? { signal: cancellationSignal } : {}),
          ...(portableNeedsAgentPrefix ? { preparedRequest: preparedPortableRequest() } : {}),
        });
    }
    // Every route that sends the agent's prepared prefix can extend the
    // withheld ordinary request.
    if (portableNeedsAgentPrefix)
      summarize.withheldWireHistory = () =>
        remotePrefix.agent ? takeWithheldCompactionInput(remotePrefix.agent) : undefined;
    return summarize;
  };
  // Prompt-cache prefix for remote_v2 MUST match ordinary turns:
  // tools → instructions → history. Filled after buildAgent for every
  // compact path (including operator /compact, which now builds the agent
  // first so it does not send empty tools/instructions).
  const remoteCompactionRequester: RemoteCompactionV2Requester | undefined =
    resolvedModel && billingState.isCodexTurn
      ? Object.assign(
          async (s: Settings, m: Array<Record<string, unknown>>) => {
            // The remote compaction request is a paid model request: the task
            // usage limit admits it exactly like the portable summarizer above.
            await ensureSessionUsageLimitAllowsBetweenModelCalls(db, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
            });
            return await withCodexRemoteCompaction(async () => {
              if (!remotePrefix.agent) throw new Error("Compaction agent is unavailable");
              const preparedRequest = preparedCompactionRequest(remotePrefix.agent);
              return observeCompactionRequests(() =>
                requestRemoteCompactionV2(s, m, {
                  client: resolvedModel.client,
                  provider: resolvedModel.provider,
                  model: turnExecutionPolicy.upstreamModelId,
                  preparedRequest,
                  captureAgent: remotePrefix.agent!,
                  signal: cancellationSignal,
                  onUsage: recordCompactionUsage,
                }),
              );
            });
          },
          {
            withheldWireHistory: () =>
              remotePrefix.agent ? takeWithheldCompactionInput(remotePrefix.agent) : undefined,
          },
        )
      : undefined;
  const publishCompactionLiveEvents = async (events: SessionEvent[]) => {
    await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, events);
  };
  const publishCompactionOutcomeEvents = async (events: SessionEvent[]) => {
    if (events.some((event) => event.type === "session.context.compacted")) {
      // The summary and recovery reset already committed under the attempt
      // fence. Skipped compaction does not prove successful model progress.
      await subscriptionCoreTurnOf(providerTurn)?.requests?.checkpoint();
      attempt.providerRecoveryCount = 0;
      if (attempt.providerRecoveryObservation) {
        recordProviderRecoveryOutcome(observability, {
          route: attempt.modelMetricRoute,
          cause: attempt.providerRecoveryObservation.cause,
          outcome: "recovered",
          elapsedMs: Date.now() - attempt.providerRecoveryObservation.startedAt,
        });
        attempt.providerRecoveryObservation = undefined;
      }
    }
    // `compaction.started` was already fanout via publishCompactionLiveEvents.
    await publishDurableSessionEvents(
      bus,
      input.workspaceId,
      input.sessionId,
      events.filter((event) => event.type !== "session.context.compaction.started"),
    );
  };
  // Portable compaction prepares the ordinary agent request first so tool
  // schemas, instructions and settings match the warm cache prefix, on every
  // wire API (see portableCompactionUsesPreparedPrefix).
  const compactionOnlyTurn = turn.source === "compaction";
  const compactionModeOptions = {
    codexCompactionMode: session.codexCompactionMode,
    ...(agentPrompt
      ? {
          agentPrompt: {
            revision: agentPrompt.revision,
            // A compaction-only turn runs no model turn after it, so the
            // folded revision needs no history item for the rest of it.
            ...(compactionOnlyTurn
              ? {}
              : {
                  inPrompt: agentPrompt.instructions === null ? null : agentPrompt.revision,
                }),
          },
        }
      : {}),
    isCodexSubscriptionTurn: billingState.isCodexTurn,
    onCompactionStarted: (trigger: "auto" | "operator" | "proactive" | "overflow") =>
      recordContextCompactionStarted(observability, trigger),
    // A summary that fails terminally falls back to trimming history, but
    // never one cut short by this attempt's own cancellation.
    ...(cancellationSignal ? { cancellationSignal } : {}),
    observability,
    publishLiveEvents: publishCompactionLiveEvents,
    ...(remoteCompactionRequester ? { requestRemoteCompactionV2: remoteCompactionRequester } : {}),
  } as const;

  const remoteV2CompactionNeedsAgentPrefix =
    Boolean(remoteCompactionRequester) && session.codexCompactionMode === "remote_v2";
  const settleDeferredSteerAfterCompaction = async (): Promise<RunAgentTurnResult | null> => {
    if (compactionOnlyTurn) return null;
    const pending = await hasPendingSteerAfterContextCompaction(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: turn.id,
      executionGeneration: attempt.executionGeneration,
      attemptId: input.attemptId,
    });
    if (!pending) return null;
    const settled = await eventing.settle({
      events: [
        {
          type: "turn.superseded",
          payload: { reason: "steer", deferredUntilCompaction: true },
        },
        { type: "session.status.changed", payload: { status: "queued" } },
      ],
      turnStatus: "superseded",
      sessionStatus: "queued",
      activeTurnId: null,
      requirePendingSteer: true,
    });
    // Withdrawn between the read and the locked settlement: keep working.
    if (settled === "pending_steer_withdrawn") return null;
    if (!settled) {
      return claimedResult({ status: "cancelled", exitReason: "steer_handover_refused" });
    }
    // Metrics currently group user-directed supersession with cancellation;
    // the durable turn outcome remains the precise `superseded` truth.
    control.turnMetricOutcome = "cancelled";
    control.activityStatus = "idle";
    return claimedResult({ status: "idle" });
  };
  if (compactionOnlyTurn && !remoteV2CompactionNeedsAgentPrefix && !portableNeedsAgentPrefix) {
    const renderedCompactionInstructions = standaloneCompactionInstructions({
      settings: eventing.modelRunSettings,
      session,
      workspaceAgentInstructions,
      workspaceAgentIdentity,
      structuredWorkspacePolicyActive,
      workspaceMemory,
      rig: rigVersion && rigName ? { name: rigName, version: rigVersion.version } : undefined,
      lazyToolTransport,
      toolRouterInHistory: session.agent
        ? await sessionHasToolRouterHistory(db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
          })
        : false,
      agentInstructions: agentPrompt?.instructions,
    });
    // The summary request repeats the system prompt this live history's
    // requests sent (its prompt epoch), so it reads their cached prefix.
    const storedEpoch = await readSessionPromptEpoch(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      modelKey: promptEpochModelKey(turnExecutionPolicy),
    }).catch(() => null);
    const compactionInstructions = storedEpoch?.instructions ?? renderedCompactionInstructions;
    const requestTrigger = await sessionCompactionRequestTrigger(
      db,
      input.workspaceId,
      input.sessionId,
    );
    const requested = requestTrigger !== null;
    let outcome: Awaited<ReturnType<typeof maybeCompactContext>> | null = null;
    if (requested) {
      try {
        outcome = await waitForTurnOperation(
          maybeCompactContext(
            db,
            eventing.modelRunSettings,
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: turn.id,
              executionGeneration: attempt.executionGeneration,
              attemptId: input.attemptId,
            },
            session.lastInputTokens,
            compactionSummarizerFor(compactionInstructions),
            {
              force: true,
              clearRequestedCompaction: true,
              trigger: requestTrigger ?? "operator",
              // The idle checkpoint request runs only when it can help.
              ...(requestTrigger === "proactive" ? { tokenThresholdTrigger: true } : {}),
              materializeHistory: media.materializeScreenshotHistory,
              projectModelInput: compactionModelHistoryProjector,
              ...compactionModeOptions,
            },
          ),
          cancellationSignal,
          undefined,
        );
      } catch (error) {
        // Codex retries retryable checkpoint-provider failures rather than
        // treating them as a semantic compaction result. Keep the operator
        // request pending and let the ordinary same-turn provider/capacity
        // recovery path re-dispatch this exact maintenance execution.
        if (shouldRecoverCompactionProviderFailure(error)) throw error;
        if (error instanceof TurnAttemptFencedError) throw error;
        if (isContextCompactionInterruption(error, cancellationSignal)) {
          // The attempt's own cancellation (worker shutdown, control) ended
          // this checkpoint, not the provider. Keep the request pending for
          // the recovered attempt and let the cancellation propagate.
          await settleContextCompactionInterruption(
            db,
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: turn.id,
              executionGeneration: attempt.executionGeneration,
              attemptId: input.attemptId,
            },
            { publishLiveEvents: publishCompactionLiveEvents, observability },
          );
          throw error;
        }
        // `compaction.started` may already be live — settle skipped before
        // failing the turn so the timeline cannot stick on Compacting…
        const landmark = await settleFailedContextCompactionLandmark(
          db,
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: turn.id,
            executionGeneration: attempt.executionGeneration,
            attemptId: input.attemptId,
          },
          {
            clearRequestedCompaction: true,
            publishLiveEvents: publishCompactionLiveEvents,
            providerRejection: compactionProviderRejection(error),
            providerMessage: compactionFailureProviderMessage(error),
          },
        );
        if (!isCompactionSummaryFailure(error)) throw error;
        if (
          !(await eventing.settle!({
            events: [
              {
                type: "turn.failed",
                payload: compactionFailureTurnEventPayload(error),
              },
              {
                type: "session.status.changed",
                payload: { status: "idle" },
              },
            ],
            turnStatus: "failed",
            sessionStatus: "idle",
            activeTurnId: null,
            ...(landmark.requestConsumed ? {} : { consumeRequestedCompactionFailure: true }),
          }))
        ) {
          return {
            exit: claimedResult({
              status: "cancelled",
              exitReason: "compaction_failure_settlement_refused",
            }),
          };
        }
        control.turnMetricOutcome = "failed";
        control.activityStatus = "idle";
        control.activityError = error;
        return { exit: claimedResult({ status: "idle" }) };
      }
      if (outcome.events.length > 0) {
        if (outcome.compacted) {
          recordContextCompaction(observability, requestTrigger ?? "operator");
        }
        await publishCompactionOutcomeEvents(outcome.events);
      }
    }
    if (
      !(await eventing.settle!({
        events: [
          {
            type: "turn.completed",
            payload: {
              maintenance: "context_compaction",
              result: outcome?.compacted ? "compacted" : (outcome?.reason ?? "already_applied"),
            },
          },
          { type: "session.status.changed", payload: { status: "idle" } },
        ],
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
      }))
    ) {
      return {
        exit: claimedResult({ status: "cancelled", exitReason: "compaction_settlement_refused" }),
      };
    }
    control.turnMetricOutcome = "completed";
    control.activityStatus = "idle";
    return { exit: claimedResult({ status: "idle" }) };
  }

  return {
    ok: {
      promptCacheKey,
      remotePrefix,
      remoteCompactionRequester,
      publishCompactionLiveEvents,
      publishCompactionOutcomeEvents,
      compactionModeOptions,
      compactionOnlyTurn,
      compactionSummarizerFor,
      settleDeferredSteerAfterCompaction,
    },
  };
}

export async function runPostAgentCompaction(
  deps: PostAgentCompactionDeps,
): Promise<PostAgentCompactionOutcome> {
  const {
    input,
    db,
    observability,
    cancellationSignal,
    control,
    attempt,
    eventing,
    claimedResult,
    turn,
    session,
    portableModelSwitchPending = false,
    resolvedModel,
    remotePrefix,
    remoteCompactionRequester,
    publishCompactionLiveEvents,
    publishCompactionOutcomeEvents,
    compactionModeOptions,
    compactionOnlyTurn,
    compactionSummarizerFor,
    settleDeferredSteerAfterCompaction,
    compactionModelHistoryProjector,
    media,
    agent,
    promptEpoch,
    compactionRequest,
  } = deps;

  // A summarizer request that sends the system prompt itself repeats the
  // one this live history's requests sent (its prompt epoch), so it reads
  // their cached prefix.
  const storedEpoch = await promptEpoch?.stored();
  const agentInstructions =
    storedEpoch && storedEpoch.instructions !== null
      ? storedEpoch.instructions
      : typeof agent.instructions === "string"
        ? agent.instructions
        : "";
  const preparedPortable =
    portableCompactionUsesPreparedPrefix(resolvedModel?.provider.api) &&
    !(remoteCompactionRequester && session.codexCompactionMode === "remote_v2");
  const compactSummarizer = compactionSummarizerFor(
    agentInstructions.trim() ? agentInstructions : undefined,
  );
  if (remoteCompactionRequester || preparedPortable) {
    // The prefix is captured only after this agent passes normal SDK preparation.
    remotePrefix.agent = agent;
  }

  if (compactionOnlyTurn) {
    const requestTrigger = await compactionRequest.take();
    const requested = requestTrigger !== null;
    let outcome: Awaited<ReturnType<typeof maybeCompactContext>> | null = null;
    if (
      requested &&
      (preparedPortable ||
        (remoteCompactionRequester && session.codexCompactionMode === "remote_v2"))
    ) {
      queuePreparedCompaction(
        agent,
        new CompactionNeededError({
          trigger: "operator",
          signalSource: "operator",
          signalTokens: session.lastInputTokens ?? 0,
          thresholdTokens: compactionThresholdTokens(eventing.modelRunSettings),
        }),
      );
      return { ok: { compactSummarizer } };
    }
    if (requested) {
      try {
        outcome = await waitForTurnOperation(
          maybeCompactContext(
            db,
            eventing.modelRunSettings,
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: turn.id,
              executionGeneration: attempt.executionGeneration,
              attemptId: input.attemptId,
            },
            session.lastInputTokens,
            compactSummarizer,
            {
              force: true,
              clearRequestedCompaction: true,
              trigger: requestTrigger ?? "operator",
              // The idle checkpoint request runs only when it can help.
              ...(requestTrigger === "proactive" ? { tokenThresholdTrigger: true } : {}),
              projectModelInput: compactionModelHistoryProjector,
              ...compactionModeOptions,
            },
          ),
          cancellationSignal,
          undefined,
        );
      } catch (error) {
        // Codex retries retryable checkpoint-provider failures rather than
        // treating them as a semantic compaction result. Keep the operator
        // request pending and let the ordinary same-turn provider/capacity
        // recovery path re-dispatch this exact maintenance execution.
        if (shouldRecoverCompactionProviderFailure(error)) throw error;
        if (error instanceof TurnAttemptFencedError) throw error;
        if (isContextCompactionInterruption(error, cancellationSignal)) {
          // The attempt's own cancellation (worker shutdown, control) ended
          // this checkpoint, not the provider. Keep the request pending for
          // the recovered attempt and let the cancellation propagate.
          await settleContextCompactionInterruption(
            db,
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: turn.id,
              executionGeneration: attempt.executionGeneration,
              attemptId: input.attemptId,
            },
            { publishLiveEvents: publishCompactionLiveEvents, observability },
          );
          throw error;
        }
        const landmark = await settleFailedContextCompactionLandmark(
          db,
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: turn.id,
            executionGeneration: attempt.executionGeneration,
            attemptId: input.attemptId,
          },
          {
            clearRequestedCompaction: true,
            publishLiveEvents: publishCompactionLiveEvents,
            providerRejection: compactionProviderRejection(error),
            providerMessage: compactionFailureProviderMessage(error),
          },
        );
        if (!isCompactionSummaryFailure(error)) throw error;
        if (
          !(await eventing.settle!({
            events: [
              {
                type: "turn.failed",
                payload: compactionFailureTurnEventPayload(error),
              },
              {
                type: "session.status.changed",
                payload: { status: "idle" },
              },
            ],
            turnStatus: "failed",
            sessionStatus: "idle",
            activeTurnId: null,
            ...(landmark.requestConsumed ? {} : { consumeRequestedCompactionFailure: true }),
          }))
        ) {
          return {
            exit: claimedResult({
              status: "cancelled",
              exitReason: "compaction_failure_settlement_refused",
            }),
          };
        }
        control.turnMetricOutcome = "failed";
        control.activityStatus = "idle";
        control.activityError = error;
        return { exit: claimedResult({ status: "idle" }) };
      }
      if (outcome.events.length > 0) {
        if (outcome.compacted) {
          recordContextCompaction(observability, requestTrigger ?? "operator");
        }
        await publishCompactionOutcomeEvents(outcome.events);
      }
    }
    if (
      !(await eventing.settle!({
        events: [
          {
            type: "turn.completed",
            payload: {
              maintenance: "context_compaction",
              result: outcome?.compacted ? "compacted" : (outcome?.reason ?? "already_applied"),
            },
          },
          { type: "session.status.changed", payload: { status: "idle" } },
        ],
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
      }))
    ) {
      return {
        exit: claimedResult({ status: "cancelled", exitReason: "compaction_settlement_refused" }),
      };
    }
    control.turnMetricOutcome = "completed";
    control.activityStatus = "idle";
    return { exit: claimedResult({ status: "idle" }) };
  }

  if (
    preparedPortable ||
    (remoteCompactionRequester && session.codexCompactionMode === "remote_v2")
  ) {
    const forced = (await compactionRequest.take()) !== null;
    const thresholdTokens = compactionThresholdTokens(eventing.modelRunSettings);
    if (
      forced ||
      ((attempt.triggerType === "user.message" ||
        attempt.triggerType === "system.update.delivered") &&
        (session.lastInputTokens ?? 0) >= thresholdTokens)
    ) {
      queuePreparedCompaction(
        agent,
        new CompactionNeededError({
          trigger: forced ? "operator" : "threshold",
          signalSource: forced ? "operator" : "provider",
          signalTokens: session.lastInputTokens ?? 0,
          thresholdTokens,
        }),
      );
    }
    return { ok: { compactSummarizer } };
  }

  // Pre-turn durable context compaction. When the single Codex-parity
  // threshold is crossed, this summarizes active history and rebuilds active
  // history as [user messages..., summary] BEFORE the model input is read.
  // Summarizer context overflows drop one oldest summarizer-input item and
  // retry, exactly like Codex. Other failures end this turn honestly.
  // Run before every fresh inference. Approval resumes continue the
  // turn they paused and recovering attempts already compacted, if needed,
  // before the first attempt's model boundary. A chat moving off Codex remote
  // compaction rebuilds Codex's checkpoint here whatever triggered the turn,
  // since no other model can read it.
  if (
    attempt.triggerType === "user.message" ||
    attempt.triggerType === "system.update.delivered" ||
    portableModelSwitchPending
  ) {
    let forcedTrigger: Awaited<ReturnType<typeof sessionCompactionRequestTrigger>> = null;
    try {
      // Operator /compact (the slash command) sets a durable request flag;
      // observe it without consuming it so a failed/stale attempt cannot
      // lose the request. The replacement transaction clears it on success.
      forcedTrigger = await compactionRequest.take();
      const outcome = await waitForTurnOperation(
        maybeCompactContext(
          db,
          eventing.modelRunSettings,
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: attempt.turnId!,
            executionGeneration: attempt.executionGeneration,
            attemptId: input.attemptId,
          },
          session.lastInputTokens,
          // Provider-aware summarizer: when the turn's model resolved to a
          // registry provider, summarize on THAT provider's client + wire API
          // (a chat provider can't summarize through OpenAI/Azure). Null
          // resolution uses the built-in Responses summarizer with the same
          // session prompt-cache key as the main model calls.
          compactSummarizer,
          forcedTrigger !== null
            ? {
                force: true,
                clearRequestedCompaction: true,
                trigger: forcedTrigger,
                ...(forcedTrigger === "proactive" ? { tokenThresholdTrigger: true } : {}),
                materializeHistory: media.materializeScreenshotHistory,
                projectModelInput: compactionModelHistoryProjector,
                ...compactionModeOptions,
              }
            : {
                trigger: "auto",
                materializeHistory: media.materializeScreenshotHistory,
                projectModelInput: compactionModelHistoryProjector,
                ...compactionModeOptions,
              },
        ),
        cancellationSignal,
        undefined,
      );
      if (outcome.events.length > 0) {
        if (outcome.compacted) {
          const compactionTrigger = forcedTrigger ?? undefined;
          recordContextCompaction(observability, compactionTrigger ?? "auto");
        }
        await publishCompactionOutcomeEvents(outcome.events);
      }
      if (
        outcome.events.some(
          (event) =>
            event.type === "session.context.compacted" ||
            event.type === "session.context.compaction.skipped",
        )
      ) {
        const deferredSteer = await settleDeferredSteerAfterCompaction();
        if (deferredSteer) return { exit: deferredSteer };
      }
    } catch (compactError) {
      if (shouldRecoverCompactionProviderFailure(compactError)) throw compactError;
      if (compactError instanceof TurnAttemptFencedError) throw compactError;
      if (isContextCompactionInterruption(compactError, cancellationSignal)) {
        await settleContextCompactionInterruption(
          db,
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: attempt.turnId!,
            executionGeneration: attempt.executionGeneration,
            attemptId: input.attemptId,
          },
          { publishLiveEvents: publishCompactionLiveEvents, observability },
        );
        throw compactError;
      }
      const landmark = await settleFailedContextCompactionLandmark(
        db,
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: attempt.turnId!,
          executionGeneration: attempt.executionGeneration,
          attemptId: input.attemptId,
        },
        {
          clearRequestedCompaction: forcedTrigger !== null,
          publishLiveEvents: publishCompactionLiveEvents,
          providerRejection: compactionProviderRejection(compactError),
          providerMessage: compactionFailureProviderMessage(compactError),
        },
      );
      if (!isCompactionSummaryFailure(compactError)) throw compactError;
      const deferredSteer = await settleDeferredSteerAfterCompaction();
      if (deferredSteer) return { exit: deferredSteer };
      observability.error("context compaction failed", {
        error: compactError,
        sessionId: input.sessionId,
        turnId: attempt.turnId,
        ...safeErrorDiagnostic(compactError),
      });
      if (
        !(await eventing.settle!({
          events: [
            {
              type: "turn.failed",
              payload: compactionFailureTurnEventPayload(compactError),
            },
            { type: "session.status.changed", payload: { status: "idle" } },
          ],
          turnStatus: "failed",
          sessionStatus: "idle",
          activeTurnId: null,
          ...(forcedTrigger !== null && !landmark.requestConsumed
            ? { consumeRequestedCompactionFailure: true }
            : {}),
        }))
      ) {
        return {
          exit: claimedResult({
            status: "cancelled",
            exitReason: "compaction_failure_settlement_refused",
          }),
        };
      }
      control.turnMetricOutcome = "failed";
      control.activityStatus = "idle";
      control.activityError = compactError;
      return { exit: claimedResult({ status: "idle" }) };
    }
  }

  return { ok: { compactSummarizer } };
}
