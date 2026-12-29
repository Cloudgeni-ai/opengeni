import { encodeContextParts } from "@opengeni/contracts";
import {
  ModelContextSnapshotContentCache,
  isSessionCompactionRequested,
  persistModelContextSnapshot,
} from "@opengeni/db";
import {
  type CodemodeTokenWriterSession,
  type ModelRoute,
  type OpenGeniRuntime,
  type RunCredentialCommandSession,
  compactionThresholdTokens,
  queueSandboxSetupNotice,
  softSetupFailureNotice,
} from "@opengeni/runtime";
import {
  recordModelPreparationPhase,
  recordTurnStartupPhase,
  recordTurnWorkerPreparationTotal,
} from "../../../observability-metrics/turn-startup";
import { isAuxiliaryProviderDispatch } from "../../auxiliary-provider-dispatch";
import { requestImageCompactionThreshold } from "../compaction-prep";
import { pendingToolCallFromSdkEvent } from "../history";
import { publishStartupProgress } from "../model-usage/events";
import { recordUnsuccessfulModelResponseUsage } from "../model-usage/metrics";
import { modelResponseContextSignal } from "../model-usage/response-terminal";
import { subscriptionCoreTurnOf } from "../turn-context";
import {
  publishFallbackProviderRequestStart,
  recordFallbackProviderDispatchAtWire,
} from "./fallback-provider";
import { type StreamAttempt, enterModelRequestStage } from "./model-stream";
import {
  onModelRoute,
  servingProcessingResidency,
  servingProductModelId,
  servingProvider,
} from "./turn-stream";

export async function runStreamOnce(
  modelStream: StreamAttempt,
): ReturnType<OpenGeniRuntime["runStream"]> {
  const {
    input,
    settings,
    db,
    runtime,
    observability,
    runtimeCancellationSignal,
    dispatchId,
    attempt,
    billingState,
    sandboxState,
    eventing,
    providerTurn,
    leases,
    historySink,
    media,
    attachCodemodeTokenRenewal,
    attachRunCredentialRenewal,
    recordCompanyBrainContributionReceiptOnce,
    modelUsageDispatchId,
    workerPreparationStartedAt,
    fileDownloadsMaterializedForRun,
    activeSandboxBackend,
    groupBoxBackend,
    turnExecutionPolicy,
    agent,
    promptEpoch,
    resolvedModel,
    searchRecords,
    initialRunCredentialMaterial,
    sandboxEnvironment,
    sandboxCodemodeToken,
    sandboxCodemodeTokenExpiresAt,
    runCredentialResolver,
  } = modelStream.run.deps;

  // Eager owned sessions must settle the exact platform-setup provider
  // promise before the long model stream starts; otherwise one admission
  // would remain in flight for the entire turn and suppress every
  // heartbeat capture. Lazy setup already runs under the same wrapper in
  // its first-operation provisioner above. The first stream may join a
  // setup the worker started alongside file delivery and input preparation.
  await modelStream.eagerOwnedSandboxSetup.beforeModelStream(
    {
      preparedInput: modelStream.run.runInput!,
      fileDownloadsMaterialized: fileDownloadsMaterializedForRun,
    },
    modelStream.run.deps.deliveredFileDirectories,
  );
  // Conservative request boundary: once control enters runStream, the
  // provider may have accepted work even if no response/event follows.
  // Escaped MCP setup timeouts are automatically recoverable only
  // before this line.
  recordCompanyBrainContributionReceiptOnce();
  if (!eventing.firstModelRequestPreparationRecorded) {
    // The request audit below is an awaited append, so it commits after
    // this receipt without the preparation waiting on it.
    await publishStartupProgress(eventing, [
      {
        type: "turn.startup.phase.started",
        payload: { phase: "model_preparation" },
      },
    ]);
    eventing.firstModelRequestPreparationStartedAt = performance.now();
    eventing.firstModelRequestCheckpointAt = eventing.firstModelRequestPreparationStartedAt;
  }
  const streamInitializationStartedAt = performance.now();
  let streamInitializationOutcome: "completed" | "failed" = "completed";
  try {
    // This histogram describes worker preparation until the first entry
    // into the runtime. Lazy SDK request preparation and the durable
    // model-request audit happen after this boundary and have their own
    // phase metrics. Context-compaction recovery re-enters
    // runStreamAttempt; recording again would fold the prior request and
    // compaction into a bogus second startup sample.
    if (!modelStream.run.workerPreparationTotalRecorded) {
      modelStream.run.workerPreparationTotalRecorded = true;
      recordTurnWorkerPreparationTotal(observability, {
        provider: turnExecutionPolicy.providerId,
        backend: activeSandboxBackend ?? groupBoxBackend,
        outcome: "completed",
        durationSeconds: (performance.now() - workerPreparationStartedAt) / 1_000,
      });
    }
    attempt.modelRequestStarted = true;
    // Consecutive snapshots of this run repeat nearly all their content.
    const modelContextContentCache = new ModelContextSnapshotContentCache();
    modelStream.run.providedSessionMoves.runStarting();
    return await runtime.runStream(agent, modelStream.run.runInput!, eventing.modelRunSettings, {
      onCompactionHandover: (error) => {
        modelStream.compactionHandover = error;
      },
      ...(modelStream.run.modelRouteFallback
        ? {
            modelRouteFallback: modelStream.run.modelRouteFallback.fallback,
            onModelRoute: (route: ModelRoute) => onModelRoute(modelStream.run, route),
          }
        : {}),
      beforeModelRequest: (point) => {
        modelStream.streamTiming.onModelRequestEntry(point);
        modelStream.stepTiming.onModelEntry(point);
        const admitted = modelStream.modelCallAdmission.beforeModelRequest(point);
        // A transport recheck joins the call's admission; only the model
        // entry's own admission ends before the request is built.
        return point === "transport"
          ? admitted
          : admitted.then(() => enterModelRequestStage(modelStream, "request_build"));
      },
      onModelResponse: (event) => {
        modelStream.stepTiming.onModelResponse();
        modelStream.responseCreditPolicyRevisions.add(modelStream.run.creditPolicyRevision);
        return modelStream.modelCallAdmission.onModelResponse(event);
      },
      // The provider bills a failed, incomplete or interrupted response
      // although the request fails: record its usage, or an estimate when
      // it reported none (charging nothing). An interrupted request has no
      // terminal, so the latest request's context summary is still its own.
      onUnsuccessfulModelResponse: async (report) => {
        await recordUnsuccessfulModelResponseUsage({
          report,
          unreportedUsage: {
            calibration: modelStream.run.modelResponseState.unreportedUsage,
            contextParts: modelStream.latestContextSummary?.parts,
          },
          settings,
          db,
          observability,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: modelStream.run.activeTurnId,
          turnAttemptId: input.attemptId,
          dispatchId: modelUsageDispatchId,
          provider: servingProvider(modelStream.run)?.id ?? settings.openaiProvider,
          providerApi: servingProvider(modelStream.run)?.api ?? "responses",
          model: servingProductModelId(modelStream.run),
          latencyMode: turnExecutionPolicy.latencyMode,
          externallyBilled: billingState.isExternallyBilledTurn,
          chargesOpenGeniCredits: billingState.chargesOpenGeniCredits,
          ...(billingState.isByokTurn !== undefined ? { byok: billingState.isByokTurn } : {}),
          creditPolicyRevision: modelStream.run.creditPolicyRevision,
          subscriptionConnectionId: subscriptionCoreTurnOf(providerTurn)?.connectionId ?? null,
          processingResidency: servingProcessingResidency(modelStream.run),
        });
      },
      // No tool of a response runs before its calls are durable: the
      // pending-call receipt crash recovery resolves, and the created
      // event. The consumer commits them with the response's usage
      // (see openResponseItems below).
      beforeToolExecution: async (items) => {
        modelStream.stepTiming.onToolGateEnter();
        // The producer may get here before the consumer has read the
        // response's end (the consumer lags while it awaits a write). The
        // claim then picks these items up. Keep them for it even when the
        // response has no calls to wait for: its items only close when
        // they are known, and the next model entry waits for that.
        // An open bundle is this response's: the previous one closed
        // before this response's request was admitted.
        if (modelStream.openResponseItems?.isOpen()) modelStream.openResponseItems.streamed(items);
        else modelStream.streamedResponseItems = items;
        await modelStream.modelCallAdmission.awaitToolCallsDurable(
          items.flatMap((item) => {
            const call = pendingToolCallFromSdkEvent({ type: "run_item_stream_event", item });
            return call ? [call.callId] : [];
          }),
        );
        modelStream.stepTiming.onToolGateRelease();
      },
      onToolCallTiming: (event) => modelStream.stepTiming.onToolCall(event),
      onContentlessModelResponse: () => {
        modelStream.run.contentlessResponseHandover = true;
      },
      onCutOffToolCall: ({ detail, requestId }) => {
        // Its usage was recorded as an unsuccessful response's.
        modelStream.streamSawPerResponseUsage = true;
        observability.warn("Claude response with tool calls was cut off", {
          sessionId: input.sessionId,
          turnId: modelStream.run.activeTurnId,
          detail,
          requestId,
        });
      },
      ...(modelStream.run.steerWatch
        ? { modelPreemption: () => modelStream.run.steerWatch?.signal() }
        : {}),
      // One resolver per model run: a run after compaction settles the
      // epoch of the new live history.
      ...(promptEpoch ? { promptEpoch: promptEpoch.resolver() } : {}),
      signal: runtimeCancellationSignal,
      sandboxEnvironment,
      // Settled by turn input above; the same for every model call of the run.
      searchRecordForm: searchRecords.form,
      onModelVisibleContext: async (snapshot, capture) => {
        const requestSettings = eventing.modelRunSettings;
        modelStream.latestContextSummary = {
          v: 1,
          windowTokens:
            requestSettings.contextWindowTokens > 0 ? requestSettings.contextWindowTokens : null,
          compactAtTokens: compactionThresholdTokens(requestSettings) || null,
          parts: capture?.contextParts ? encodeContextParts(capture.contextParts) : null,
        };
        await persistModelContextSnapshot(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: modelStream.run.activeTurnId,
          attemptId: input.attemptId,
          executionGeneration: attempt.executionGeneration,
          snapshot,
          contentCache: modelContextContentCache,
        });
      },
      onRuntimeEvent: async (event) => {
        await leases.renewServing("runtime_event");
        if (leases.servingLost()) {
          throw new Error("Provider credential lease expired during the active turn");
        }
        await eventing.publish!([{ type: event.type, payload: event.payload }], true);
      },
      // P1.2: inject the resumed box NON-OWNED (the SDK never reaps it — the
      // keystone). Absent when the flag is off -> legacy build-and-discard.
      ...(modelStream.ownedEstablished
        ? {
            ownedSandbox: {
              client: modelStream.ownedEstablished.client,
              session: modelStream.ownedEstablished.session,
              ...(sandboxState.resolvedSandbox?.established.sessionState
                ? {
                    sessionState: sandboxState.resolvedSandbox.established.sessionState,
                  }
                : {}),
              // Pin platform setup (hooks + file materialization) to the un-proxied
              // established box — never through the routing proxy, which would
              // re-route those execs onto a machine swapped in mid-turn.
              ...(sandboxState.setupBoxSession
                ? { setupSession: sandboxState.setupBoxSession }
                : {}),
              ...(fileDownloadsMaterializedForRun ? { fileDownloadsMaterialized: true } : {}),
              // Both owned paths execute setup outside runStream: eager just
              // above under its exact admission, lazy in the provisioner.
              deferredSetup: true,
            },
          }
        : {}),
      ...(activeSandboxBackend !== "selfhosted" &&
      sandboxCodemodeToken &&
      sandboxCodemodeTokenExpiresAt &&
      !sandboxState.lazyOwnedSandbox
        ? {
            onCodemodeTokenSessionReady: async (tokenSession: CodemodeTokenWriterSession) => {
              const renewalSession =
                (sandboxState.setupBoxSession as CodemodeTokenWriterSession | null) ?? tokenSession;
              await attachCodemodeTokenRenewal(renewalSession);
            },
          }
        : {}),
      ...(runCredentialResolver
        ? {
            runCredentialSessionId: input.sessionId,
            ...(!sandboxState.lazyOwnedSandbox
              ? {
                  onRunCredentialSessionReady: async (
                    credentialSession: RunCredentialCommandSession,
                  ) => {
                    const pinnedCredentialSession = sandboxState.setupBoxSession
                      ? (sandboxState.setupBoxSession as RunCredentialCommandSession)
                      : credentialSession;
                    const softFailure = await attachRunCredentialRenewal(
                      pinnedCredentialSession,
                      initialRunCredentialMaterial,
                    );
                    // No turn input is left to add to; the notice joins
                    // the next plain-text tool result.
                    if (softFailure) {
                      queueSandboxSetupNotice(agent, softSetupFailureNotice([softFailure]));
                    }
                  },
                }
              : {}),
          }
        : {}),
      ...(eventing.modelRunSettings.sandboxBackend !== "none"
        ? {
            onSandboxSessionReady: async (sandboxSession: CodemodeTokenWriterSession) => {
              media.sdkOwnedSandboxSession = sandboxSession;
              for (const receipt of media.generatedImageReceiptsCreatedThisTurn.values()) {
                await media.materializeGeneratedImageInOwnedSdkSession(receipt, sandboxSession);
              }
            },
          }
        : {}),
      contextCompactionSignal: () =>
        modelResponseContextSignal(
          modelStream.run.modelResponseState,
          modelStream.responseCountBeforeStream,
        ),
      contextCompactionRequested: () =>
        isSessionCompactionRequested(db, input.workspaceId, input.sessionId),
      contextHistoryFootprint: {
        storedFootprint: historySink.historyFootprintCompactionSignal,
        imageThreshold: requestImageCompactionThreshold(
          resolvedModel?.provider,
          eventing.modelRunSettings,
        ),
      },
      contextAutomaticCompaction: {
        declinedAtNewHistoryTokens: () => modelStream.run.automaticCompaction.declinedAt,
        onThresholdChecked: (deferred) => {
          modelStream.run.automaticCompaction.deferredAtLastCheck = deferred;
        },
      },
      onModelPreparationPhase: (measurement) =>
        recordModelPreparationPhase(observability, {
          provider: turnExecutionPolicy.providerId,
          backend: activeSandboxBackend ?? groupBoxBackend,
          measurement,
        }),
      ...(!modelStream.providerPublishesNativeRequestEvents
        ? {
            onModelTransportStarted: () => recordFallbackProviderDispatchAtWire(modelStream),
          }
        : {}),
      onModelTransportDispatched: (clock) => {
        if (isAuxiliaryProviderDispatch()) return;
        modelStream.run.onTitleDispatch?.();
        eventing.preparedTools?.startDeferredPreparation?.();
        modelStream.streamTiming.onProviderDispatch();
        modelStream.stepTiming.onDispatch();
        eventing.initialModelWireDispatch.record(
          { provider: modelStream.streamProvider, dispatchId },
          clock,
        );
        publishFallbackProviderRequestStart(modelStream);
      },
      onPromptCacheFingerprint: (fingerprint) => {
        if (isAuxiliaryProviderDispatch()) return;
        modelStream.latestPromptCacheRequest = fingerprint;
      },
      ...(eventing.toolCancellationFenceRef.current
        ? {
            turnToolCancellationFence: eventing.toolCancellationFenceRef.current,
          }
        : {}),
    });
  } catch (error) {
    streamInitializationOutcome = "failed";
    throw error;
  } finally {
    recordTurnStartupPhase(observability, {
      phase: "runtime_stream_initialization",
      provider: turnExecutionPolicy.providerId,
      backend: activeSandboxBackend ?? groupBoxBackend,
      outcome: streamInitializationOutcome,
      durationSeconds: (performance.now() - streamInitializationStartedAt) / 1_000,
    });
  }
}
