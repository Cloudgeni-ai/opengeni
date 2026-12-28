import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import type { AppContextValue } from "../../app-context";
import { FailureRecoveryBoundary } from "../../components/session/failure-recovery-boundary";
import { UnavailableModelNotice } from "../../components/session/unavailable-model-notice";
import { useCardContinueWanted } from "../../lib/card-verification";
import { pickerPolicyRunnable } from "../../lib/composer-send-blocking";
import {
  detailBeyondHeadline,
  failedSessionCopy,
  failureFallbackReason,
} from "../../lib/failed-session-copy";
import {
  type FailedSessionRetryInput,
  createFailedSessionRetry,
} from "../../lib/failed-session-retry";
import { coveredModelChoice, freeCreditGap } from "../../lib/free-credit-gap";
import { findPickerRow } from "../../lib/model-policy";
import { usePublishNextTurnModel } from "../../lib/next-turn-model";
import { useSessionComposerDelivery } from "../../lib/session-composer-readiness";
import { useSessionUiFeature } from "../../lib/session-ui-features";
import { bannerFailureEventIds } from "../../lib/timeline-failure-owner";
import {
  sessionModelMissingFromCatalog,
  unavailableModelName,
  unavailableModelReplacement,
} from "../../lib/unavailable-session-model";
import type { WorkspaceModelCatalogState } from "../../lib/use-workspace-model-catalog";
import { cn } from "../../lib/utils";
import { LazySessionCardContinue, LazySessionCardRequiredRow } from "./lazy-parts";
import type { SessionChatPaneProps } from "./pane-search";
import type { PaneSending } from "./pane-sending";
import type { PaneTools } from "./pane-tools";

/** The model, effort and speed in use, and what to say when they are unavailable. */
export function usePaneModelChoice({
  tools,
  sending,
  props,
  context,
  page,
  gutter,
  modelCatalog,
  terminal,
  refusedModel,
}: {
  tools: PaneTools;
  sending: PaneSending;
  props: SessionChatPaneProps;
  context: AppContextValue;
  page: Readonly<{
    href: () => string;
    origin: () => string;
    readQuery: () => URLSearchParams;
    replaceQuery: (
      query: URLSearchParams,
      options?: { keepHistoryState?: boolean } | undefined,
    ) => void;
    assign: (url: string, options?: { replace?: boolean } | undefined) => void;
    opensBeside: boolean;
    open: (url: string) => void;
    openTab: () => Window | null;
  }>;
  gutter: string;
  modelCatalog: WorkspaceModelCatalogState;
  terminal: boolean;
  refusedModel: { sessionId: string; model: string } | null;
}) {
  const { readChatSendContext } = tools;
  const {
    sendGate,
    sendState,
    composerSendBlocker,
    workspaceAccountId,
    showPurchasePrompts,
    canBuyCredits,
    composer,
    composerView,
  } = sending;

  const composerPolicy = composer.policy;
  const [retryOperation, setRetryOperation] = useState<FailedSessionRetryInput | null>(null);
  const pendingRetryInput =
    retryOperation?.failureEventId === props.failure?.failureEventId ? retryOperation : null;
  // A failure before a logical turn exists cannot preserve an original intent.
  // Prefer detail evidence; paged timeline absence is not positive eligibility.
  const failureTurnId =
    props.session.failureDiagnostics?.eventId === props.failure?.failureEventId
      ? props.session.failureDiagnostics?.turnId
      : props.events.find((event) => event.id === props.failure?.failureEventId)?.turnId;
  const retryHasRetainedTurn = Boolean(failureTurnId);
  const retryFailedSession = useMemo(
    () =>
      createFailedSessionRetry(
        (input) => context.client.retrySession(props.session.workspaceId, props.session.id, input),
        setRetryOperation,
      ),
    [context.client, props.session.workspaceId, props.session.id],
  );
  const composerDraftLoading = composer.draftLoading;
  // The header's account menu follows this choice.
  usePublishNextTurnModel(
    props.session.id,
    composerDraftLoading ? null : (composerPolicy?.model ?? undefined),
  );
  const setComposerModel = composer.setModel;
  const setComposerReasoningEffort = composer.setReasoningEffort;
  const setComposerLatencyMode = composer.setLatencyMode;
  const hasComposerPolicy = composerPolicy !== null;
  const modelPickerDisabled =
    composer.sending ||
    composer.draftLoading ||
    !hasComposerPolicy ||
    Boolean(pendingRetryInput) ||
    sendState.noPermission === true;
  const canChooseRecoveryModel = !modelPickerDisabled;
  const refusalAdvice = useSessionUiFeature("refusalAdvice");
  // An own-key or API stop names its one fix; no model choice or free credit fixes it.
  const stopRefusal = props.creditExhausted ? props.creditRefusal : null;
  // The failure events the banner presents, which the timeline then doesn't repeat.
  const bannerFailureIds = useMemo(
    () =>
      props.failure
        ? bannerFailureEventIds(
            props.events,
            props.failure,
            // As the banner: a structural sandbox failure outranks a credit stop.
            props.creditExhausted && !props.failure.structuralSandboxFailure,
          )
        : undefined,
    [props.events, props.failure, props.creditExhausted],
  );
  // Free credit can still cover other models after this model's credit ran out.
  const creditGap =
    props.creditExhausted && !stopRefusal
      ? freeCreditGap(modelCatalog.rows, props.session.model, {
          selectedModel: composerPolicy?.model,
          preferredModel: modelCatalog.defaultSelection?.model,
        })
      : null;
  // Shown while the banner chunk loads or if it fails. On the free model the
  // generic daily-limit line then gives way to the free-model copy; that brief
  // text change keeps the free-model copy out of the direct session bundle.
  // The timeline leaves this failure's text to the banner, so the fallback
  // keeps the recorded text reachable too.
  const fallbackCopy = props.failure
    ? failedSessionCopy(
        props.failure,
        props.creditExhausted && !props.failure.structuralSandboxFailure,
        Boolean(composerPolicy && composerPolicy.model !== props.session.model),
        canChooseRecoveryModel && !props.failure.structuralSandboxFailure,
        creditGap,
        stopRefusal,
        showPurchasePrompts,
        refusalAdvice,
      )
    : null;
  const fallbackReason = fallbackCopy
    ? failureFallbackReason(fallbackCopy, canBuyCredits, showPurchasePrompts)
    : "";
  const fallbackDetail = detailBeyondHeadline(fallbackReason, fallbackCopy?.detail);
  const failureFallback = fallbackCopy ? (
    <div
      role="alert"
      className={cn("mx-auto my-2 w-full max-w-3xl text-sm text-og-fg-muted", gutter)}
    >
      {fallbackReason}
      {fallbackDetail ? (
        <details className="mt-1 text-xs">
          <summary className="cursor-pointer select-none text-og-fg-subtle hover:text-og-fg-muted">
            Details
          </summary>
          <p className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words font-og-mono text-og-2xs">
            {fallbackDetail}
          </p>
        </details>
      ) : null}
    </div>
  ) : null;
  const model = composerPolicy?.model ?? props.session.model;
  const reasoningEffort = composerPolicy?.reasoningEffort ?? props.session.reasoningEffort;
  const latencyMode = composerPolicy?.latencyMode ?? props.session.latencyMode;
  const selectedPolicyRow = findPickerRow(modelCatalog.rows, model);
  // The banner's one-click switch: the same model, effort and speed coercion as the picker.
  const chooseCoveredModel = (id: string) => {
    const row = findPickerRow(modelCatalog.rows, id);
    const choice =
      row && !modelPickerDisabled ? coveredModelChoice(row, reasoningEffort, latencyMode) : null;
    if (!choice) return;
    setComposerModel(choice.model);
    setComposerReasoningEffort(choice.effort);
    if (choice.latencyMode !== null) setComposerLatencyMode(choice.latencyMode);
  };
  const matchesFrozenSessionPolicy = Boolean(
    composerPolicy &&
    composerPolicy.model === props.session.model &&
    composerPolicy.reasoningEffort === props.session.reasoningEffort &&
    composerPolicy.latencyMode === props.session.latencyMode,
  );
  const catalogComboValid = pickerPolicyRunnable(selectedPolicyRow, reasoningEffort, latencyMode);
  // A model the catalog no longer lists (retired or removed) is refused by the
  // API, so the frozen session policy stops counting as sendable for it.
  const refusedSessionModel =
    refusedModel?.sessionId === props.session.id ? refusedModel.model : null;
  const composerModelUnavailable =
    model === refusedSessionModel ||
    sessionModelMissingFromCatalog({
      model,
      models: modelCatalog.models,
      error: modelCatalog.error,
    });
  const sessionModelUnavailable =
    props.session.model === refusedSessionModel ||
    sessionModelMissingFromCatalog({
      model: props.session.model,
      models: modelCatalog.models,
      error: modelCatalog.error,
    });
  // Only someone who can send may have the composer's model replaced: the
  // replacement is saved to their durable draft.
  const canControlSession = Boolean(
    context.accessContext.workspaceGrants
      .find((grant) => grant.workspaceId === props.session.workspaceId)
      ?.permissions.includes("sessions:control"),
  );
  // The agent was refused for a missing verified card: Add a card at that
  // step. A host that shows no purchase prompts keeps the timeline's plain row.
  const renderCardRequired = useCallback(
    (item: { text: string }) => {
      if (!showPurchasePrompts) return null;
      // The plain notice shows while the row's chunk loads, or if it fails.
      const plain = (
        <p role="status" className="px-1.5 text-sm text-og-fg-muted">
          {item.text}
        </p>
      );
      return (
        <FailureRecoveryBoundary key={props.session.id} fallback={plain}>
          <Suspense fallback={plain}>
            <LazySessionCardRequiredRow
              client={context.client}
              accountId={workspaceAccountId}
              sessionId={props.session.id}
              opensBeside={page.opensBeside}
            />
          </Suspense>
        </FailureRecoveryBoundary>
      );
    },
    [showPurchasePrompts, context.client, workspaceAccountId, props.session.id, page.opensBeside],
  );
  // The card added from this chat is verified: the chat continues from the
  // row above the composer, whatever the conversation shows (a chat opened
  // again on the way back from adding the card may not show the refused step,
  // or anything at all). Loaded only for a chat that has something to
  // continue.
  const cardContinueWanted = useCardContinueWanted(props.session.id);
  const cardContinue =
    showPurchasePrompts && cardContinueWanted ? (
      <FailureRecoveryBoundary key={props.session.id} fallback={null}>
        <Suspense fallback={null}>
          <LazySessionCardContinue
            key={props.session.id}
            client={context.client}
            workspaceId={props.session.workspaceId}
            sessionId={props.session.id}
            canMessage={canControlSession && !terminal}
            sendContext={readChatSendContext}
          />
        </Suspense>
      </FailureRecoveryBoundary>
    ) : null;
  const composerPolicyValid = Boolean(
    composerPolicy &&
    (catalogComboValid || (matchesFrozenSessionPolicy && !composerModelUnavailable)),
  );
  const noRunnableModel =
    !modelCatalog.loading &&
    modelCatalog.rows.length > 0 &&
    !modelCatalog.rows.some((row) => row.selectable);
  const composerPolicyError =
    composerPolicy && !modelCatalog.loading && !composerPolicyValid && !noRunnableModel
      ? composerModelUnavailable
        ? "This model is no longer available. Select a different model to continue."
        : "Choose a model, reasoning level, and speed supported by this session."
      : null;

  // Preselect a runnable model for the next message when the composer still
  // names an unavailable one. Accepted turns and history keep their frozen
  // model; the notice above the input names the replacement.
  const unavailableReplacement = useMemo(
    () =>
      composerModelUnavailable || sessionModelUnavailable
        ? unavailableModelReplacement({
            selectedModel: model,
            rows: modelCatalog.rows,
            defaultSelection: modelCatalog.defaultSelection,
            latencyMode,
          })
        : null,
    [
      composerModelUnavailable,
      sessionModelUnavailable,
      model,
      modelCatalog.rows,
      modelCatalog.defaultSelection,
      latencyMode,
    ],
  );
  const replacesUnavailableModel = Boolean(
    composerModelUnavailable &&
    unavailableReplacement &&
    !composerDraftLoading &&
    hasComposerPolicy &&
    !modelPickerDisabled &&
    !terminal &&
    // A failed session keeps its model until the person chooses: the
    // failure banner's Retry re-runs that turn with the composer's model.
    canControlSession &&
    !props.failure,
  );
  useEffect(() => {
    if (!replacesUnavailableModel || !unavailableReplacement) return;
    setComposerModel(unavailableReplacement.model);
    setComposerReasoningEffort(unavailableReplacement.reasoningEffort);
    if (unavailableReplacement.latencyMode) {
      setComposerLatencyMode(unavailableReplacement.latencyMode);
    }
  }, [
    replacesUnavailableModel,
    setComposerLatencyMode,
    setComposerModel,
    setComposerReasoningEffort,
    unavailableReplacement,
  ]);
  const composerDelivery = useSessionComposerDelivery(composerView, sendGate, {
    policyValid: composerPolicyValid,
    catalogLoading: modelCatalog.loading,
    replacingModel: replacesUnavailableModel,
    send: sendState,
  });
  const unavailableModelNotice =
    (sessionModelUnavailable || composerModelUnavailable) && !terminal ? (
      <UnavailableModelNotice
        modelName={unavailableModelName(sessionModelUnavailable ? props.session.model : model)}
        replacementLabel={composerModelUnavailable ? null : (selectedPolicyRow?.label ?? null)}
      />
    ) : null;

  // Send's blocker as one visible line, unless the composer is still
  // preparing or the unavailable-model notice or picker already explains it.
  const sendBlocker = composerSendBlocker();
  const visibleSendBlocker =
    terminal || (composerDelivery.preparing && sendBlocker !== "no_permission")
      ? null
      : sendBlocker === "policy" && (unavailableModelNotice || noRunnableModel || !composerPolicy)
        ? null
        : sendBlocker === "policy" && selectedPolicyRow?.selectable !== true
          ? "model_unavailable"
          : sendBlocker;

  return {
    composerPolicy,
    pendingRetryInput,
    failureTurnId,
    retryHasRetainedTurn,
    retryFailedSession,
    composerDraftLoading,
    setComposerModel,
    setComposerReasoningEffort,
    setComposerLatencyMode,
    hasComposerPolicy,
    modelPickerDisabled,
    canChooseRecoveryModel,
    stopRefusal,
    bannerFailureIds,
    creditGap,
    failureFallback,
    model,
    reasoningEffort,
    latencyMode,
    selectedPolicyRow,
    chooseCoveredModel,
    canControlSession,
    renderCardRequired,
    cardContinue,
    composerPolicyError,
    composerDelivery,
    unavailableModelNotice,
    visibleSendBlocker,
  };
}

export type PaneModelChoice = ReturnType<typeof usePaneModelChoice>;

/** The model a "model is not available" refusal named: the API detail, else the attempted input. */
export function refusedModelId(error: Error, input: unknown): string | null {
  const details = (error as { details?: Record<string, unknown> | undefined }).details;
  if (typeof details?.modelId === "string" && details.modelId) return details.modelId;
  const attempted = (input as { model?: unknown } | null)?.model;
  return typeof attempted === "string" && attempted ? attempted : null;
}
