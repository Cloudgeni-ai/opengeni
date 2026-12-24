import type { PromptCacheRequestFingerprint, SessionEventType } from "@opengeni/contracts";
import { ProviderAnswerMarkupDeltaFilter } from "@opengeni/contracts/provider-answer-text";
import { type SessionEventMutation, withDatabaseQueryCancellation } from "@opengeni/db";
import type { AgentToolMetricFamily } from "@opengeni/observability";
import { AssistantMessagePhaseTracker, HostedSearchEvidenceEchoGuard } from "@opengeni/runtime";
import {
  type ModelRequestPreDispatchStage,
  StreamTimingMetrics,
  recordModelStepPhase,
} from "../../../observability-metrics/streaming";
import {
  measureTurnStartupPhase,
  recordTurnStartupPhase,
} from "../../../observability-metrics/turn-startup";
import { isAuxiliaryProviderDispatch } from "../../auxiliary-provider-dispatch";
import { AgentStepTiming } from "../agent-step-timing";
import { type ResponseItemBundle, createModelCallAdmission } from "../model-call-admission";
import type { TurnEventPublisher } from "../model-usage/events";
import type { ModelCallContextSummaryDraft } from "../model-usage/identity";
import { settleRecordedModelUsage } from "../model-usage/settlement";
import { admitWithSubscriptionCredential } from "../subscription-core-placed";
import { type EagerOwnedSandboxSetup, createEagerOwnedSandboxSetup } from "../owned-sandbox-setup";
import { ownedTurnSandboxForAgent } from "../turn-sandbox-access";
import { revalidateModelCallAdmission } from "./call-admission";
import { ResponseReply } from "./response-reply";
import { type TurnStream, servingProvider } from "./turn-stream";

// Attempts that have settled the recorded usage of their turn's earlier attempts.
const ledgerRecoveredAttempts = new WeakSet<object>();

// The items of the response whose usage is being prepared. They commit
// in the same append as that usage (one write before any tool runs).
export type CollectedResponseItems = ResponseItemBundle<
  { type: SessionEventType; payload: unknown },
  SessionEventMutation<"event">
>;

// A response's settlement runs while the consumer reads that response's
// own items (its tool calls above all): it commits the response's usage,
// history and items in one transaction, releases the response's tools,
// then writes the usage ledger alongside them. A result of those tools
// waits only for that commit, so it is recorded while the ledger writes
// finish. Every other event, the stream end and failure handling wait
// for the whole settlement; the producer's next model request already
// waits for it through admission.
export type ResponseSettlement = {
  settled: Promise<void>;
  failed: Promise<never>;
  /** The response's usage and items are durable (or the settlement ended). */
  committed: Promise<void>;
};

/** Clears what the previous stream left behind and finishes an earlier attempt's usage, before this stream may ask for a model call. */
export async function openStreamAttempt(
  run: TurnStream,
  options: { requireTerminalModelResponse: boolean },
): Promise<void> {
  const {
    input,
    settings,
    db,
    observability,
    runtimeCancellationSignal,
    attempt,
    eventing,
    activeSandboxBackend,
    groupBoxBackend,
    turnExecutionPolicy,
  } = run.deps;

  if (!run.runInput) {
    throw new Error("Run input was not prepared");
  }
  run.steerHandover = false;
  run.additionHandover = false;
  run.contentlessResponseHandover = false;
  // Keep the fence in step with a Steer the watch already noticed.
  eventing.toolCancellationFenceRef.current?.setForegroundWaitYield(
    run.steerWatch?.signal().aborted === true,
  );
  // The previous stream was persisted before compaction; the sink is now
  // seeded from its durable replacement. Do not reconcile the old prefix
  // against that replacement while checking the next stream's admission.
  eventing.stream = undefined;
  // Compaction commits its paid usage and replacement history before this
  // boundary, both during preparation and in-activity recovery. Revalidate
  // the accepted turn's frozen human before another stream can dispatch.
  if (options.requireTerminalModelResponse) await revalidateModelCallAdmission(run);
  // An earlier attempt of this turn may have died after a response's usage
  // committed but before its ledger writes. Finish them (idempotently)
  // before this attempt's first model request can be admitted. A failed
  // read or write is retried at this attempt's next stream boundary.
  // The read runs under the turn's cancellation, which cancels its
  // statement in PostgreSQL: a slow or blocked settlement must never hold a
  // cancelled or draining turn out of sight of its abort.
  if (!ledgerRecoveredAttempts.has(attempt)) {
    try {
      await measureTurnStartupPhase(
        observability,
        {
          phase: "earlier_attempt_usage_settlement",
          provider: turnExecutionPolicy.providerId,
          backend: activeSandboxBackend ?? groupBoxBackend,
        },
        async () =>
          await withDatabaseQueryCancellation(
            db,
            runtimeCancellationSignal,
            async () =>
              await settleRecordedModelUsage(settings, db, {
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                turnId: run.activeTurnId,
                excludeAttemptId: input.attemptId,
                observability,
              }),
          ),
      );
      ledgerRecoveredAttempts.add(attempt);
    } catch (error) {
      observability.warn?.("recorded model usage settlement failed before model admission", {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        attemptId: input.attemptId,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }
  }
}

/** One model stream of the turn, from its first request to its end, handover or failure. */
export class StreamAttempt {
  readonly run: TurnStream;
  compactionHandover!: Error | undefined;
  readonly modelCallAdmission: ReturnType<typeof createModelCallAdmission>;
  readonly responseCreditPolicyRevisions = new Set<number | undefined>();
  readonly responseCountBeforeStream: number;
  // The SDK emits every processed call item for one model response before
  // it emits any result for that response. Keep that response-local batch
  // in memory so an orphan from an older response cannot pin later stable
  // calls. Durable recovery remains call/result based and needs no batch
  // schema or compatibility state.
  currentToolBatchCallIds = new Set<string>();
  // What that response holds, for the receipts of its calls.
  readonly reply = new ResponseReply();
  // Assigned from callbacks: keep the declared type, not a narrowed `null`.
  openResponseItems = null as CollectedResponseItems | null;
  // The items the SDK reported streamed for a response the consumer has not
  // claimed yet. The claim takes them, whether or not the response had calls.
  streamedResponseItems = null as readonly unknown[] | null;
  // Content-free per-call family + start time for opengeni_agent_tool_calls_total.
  readonly toolCallMetricStarts = new Map<
    string,
    { family: AgentToolMetricFamily; startedAtMs: number }
  >();
  currentToolBatchCompletedCallIds = new Set<string>();
  streamSawPerResponseUsage = false;
  streamBootstrapStartedAt = 0;
  // Deltas learn the phase a provider declares when it announces a message;
  // undeclared messages the SDK runs past (same response asks for tools)
  // are commentary. Every SDK event of this stream is normalized once.
  readonly messagePhases = new AssistantMessagePhaseTracker();
  readonly evidenceEchoGuard = new HostedSearchEvidenceEchoGuard();
  // Streamed text loses the provider's web-search citation handles and link
  // tracking before it is published; completed text loses them where events
  // are written.
  readonly providerAnswerMarkup = new ProviderAnswerMarkupDeltaFilter();
  // Text of the newest assistant message this stream completed durably.
  latestStreamedAssistantText: string | null = null;
  readonly streamProvider: string;
  readonly providerPublishesNativeRequestEvents: boolean;
  // Bounded provider label for the streaming SLIs — the resolved registry
  // provider id (or the built-in OpenAI/Azure provider), never a raw
  // user-supplied model string. Created before the stream starts so the
  // first request's model entry and provider dispatch are observed.
  readonly streamTiming: StreamTimingMetrics;
  // Where each step goes between a response and the next dispatch.
  readonly stepTiming: AgentStepTiming;
  // Wire fingerprint of the latest main request. The next model entry waits
  // for the previous response's settlement, so the response being settled
  // always belongs to the latest dispatched request (as for streamTiming).
  latestPromptCacheRequest: Promise<PromptCacheRequestFingerprint | null> | null = null;
  // Content-free summary of the latest main request, recorded with its
  // response's usage (same pairing as latestPromptCacheRequest).
  latestContextSummary: ModelCallContextSummaryDraft | null = null;
  fallbackProviderRequestStartedAt: number | null = null;
  fallbackProviderRequestLifecycleStartedAt: number | null = null;
  // When the latest request's first event arrived (diagnostics only).
  fallbackProviderFirstByteAt: number | null = null;
  fallbackProviderRequestIsStartup = true;
  // The start receipt of a follow-up request, published once the request is
  // on its way (publishFallbackProviderRequestStart).
  fallbackProviderRequestStart: Parameters<TurnEventPublisher>[0] = [];
  readonly ownedEstablished: ReturnType<typeof ownedTurnSandboxForAgent>;
  readonly eagerOwnedSandboxSetup: EagerOwnedSandboxSetup;
  streamBootstrapRecorded = false;
  // The local opening tool load and its search result precede the first
  // provider response; they are not its first byte.
  openingToolLoadInFlight = false;
  responseSettlement: ResponseSettlement | null = null;

  constructor(run: TurnStream) {
    const { settings, observability, runtimeCancellationSignal, sandboxState, resolvedModel } =
      run.deps;
    this.run = run;
    this.modelCallAdmission = createModelCallAdmission({
      signal: runtimeCancellationSignal,
      admit: () =>
        admitWithSubscriptionCredential(run.deps.providerTurn, () =>
          revalidateModelCallAdmission(run, { yieldToSteer: true }),
        ),
      observe: (phase, durationSeconds) => {
        recordModelStepPhase(observability, {
          provider: resolvedModel?.provider.id ?? settings.openaiProvider ?? "openai",
          phase,
          durationSeconds,
        });
        // The settlement wait ended; this model entry's admission begins.
        if (phase === "settlement_wait") enterModelRequestStage(this, "admission");
      },
    });
    this.responseCountBeforeStream = run.modelResponseState.responseCount;
    this.streamProvider = resolvedModel?.provider.id ?? settings.openaiProvider ?? "openai";
    this.providerPublishesNativeRequestEvents =
      resolvedModel?.provider.kind === "codex-subscription" ||
      resolvedModel?.provider.kind === "xai-subscription";
    this.streamTiming = new StreamTimingMetrics(observability, {
      provider: this.streamProvider,
    });
    this.stepTiming = new AgentStepTiming(observability);
    this.ownedEstablished = ownedTurnSandboxForAgent(sandboxState);
    this.eagerOwnedSandboxSetup =
      run.deps.eagerOwnedSandboxSetup ?? createEagerOwnedSandboxSetup(run.deps);
  }
}

export function closeResponseItems(modelStream: StreamAttempt) {
  modelStream.openResponseItems?.close();
  modelStream.openResponseItems = null;
}

/**
 * The provider a model request event names: the route the request was
 * sent on. Under a route fallback that is the fallback route once the
 * chosen route refused it, the same route its usage is recorded on.
 */
export function requestProvider(modelStream: StreamAttempt) {
  return servingProvider(modelStream.run)?.id ?? modelStream.streamProvider;
}

/**
 * A title or other auxiliary request shares the transport but is never the
 * main request's preparation.
 */
export function enterModelRequestStage(
  modelStream: StreamAttempt,
  stage: ModelRequestPreDispatchStage,
) {
  if (isAuxiliaryProviderDispatch()) return;
  modelStream.streamTiming.enterPreDispatchStage(stage);
}

export function recordStreamBootstrap(modelStream: StreamAttempt): void {
  const { observability, activeSandboxBackend, groupBoxBackend, turnExecutionPolicy, turnTools } =
    modelStream.run.deps;

  if (modelStream.streamBootstrapRecorded) return;
  modelStream.streamBootstrapRecorded = true;
  recordTurnStartupPhase(observability, {
    phase: "stream_bootstrap",
    provider: turnExecutionPolicy.providerId,
    backend: activeSandboxBackend ?? groupBoxBackend,
    outcome: "completed",
    durationSeconds: (performance.now() - modelStream.streamBootstrapStartedAt) / 1_000,
    count: turnTools.length,
  });
}

export async function awaitResponseSettlement(modelStream: StreamAttempt) {
  const inFlight = modelStream.responseSettlement;
  if (!inFlight) return;
  await inFlight.settled;
  if (modelStream.responseSettlement === inFlight) modelStream.responseSettlement = null;
}
