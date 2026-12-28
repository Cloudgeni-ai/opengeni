import { useEffect, useMemo, useRef } from "react";
import { composerSubmissionErrorMessage } from "../../../lib/format";
import { useRealtimeModelSelection } from "../../../realtime";
import { type AppContextValue, useLatestCallback } from "../../app-context";
import { useDismissedNotice } from "../../components/agents/agent-notices";
import {
  OwnSubscriptionPlanNotice,
  ownSubscriptionPlanNotice,
} from "../../components/credits/own-subscription-plan-notice";
import { ANALYTICS_COLLECTION_ENABLED_EVENT } from "../../lib/analytics-consent";
import { captureAnalyticsEvent } from "../../lib/analytics-observer";
import { composerAgentModelStep } from "../../lib/composer-agent-model";
import {
  type NewSessionSendState,
  useAccessRecheck,
  getNewSessionSendBlocker,
  newSessionCreateFailureRecord,
  newSessionSendSignature,
  newSessionStartBlockerReason,
  pickerPolicyRunnable,
  visibleNewSessionCreateFailure,
} from "../../lib/composer-send-blocking";
import { t } from "../../lib/console-text";
import { coveredModelChoice, creditRefusalGap, freeCreditGap } from "../../lib/free-credit-gap";
import { creditRefusalRecord, isPaymentRequiredError } from "../../lib/model-access";
import { composerFallbackModel } from "../../lib/model-access-onboarding";
import { findPickerRow } from "../../lib/model-policy";
import { hasAccountPermission } from "../../lib/permissions";
import { NEW_CHAT_WORDING, signupStarterSet } from "../../lib/signup-starter-set";
import type { NewChatChoices } from "./new-chat-choices";
import type { NewChatContext } from "./new-chat-context";
import type { NewChatDraft } from "./new-chat-draft";
import type { NewChatResources } from "./new-chat-resources";

/** Whether the chat can start, and what to say when it cannot. */
export function useNewChatReadiness({
  setup,
  placement,
  choices,
  draftState,
  workspaceId,
  context,
  showPurchasePrompts,
}: {
  setup: NewChatContext;
  placement: NewChatResources;
  choices: NewChatChoices;
  draftState: NewChatDraft;
  workspaceId: string;
  context: AppContextValue;
  showPurchasePrompts: boolean;
}) {
  const { connectionAccounts, workspace, modelCatalog, message, draft, personalWorkspace } = setup;
  const {
    fixedResourceCatalogEnabled,
    rigs,
    tenancyCapabilities,
    personalResourceEligibilitySettled,
    fixedResourceSelection,
    fleet,
    personalResourceCatalogRefreshPending,
  } = placement;
  const {
    modelProvided,
    setModelProvided,
    submitting,
    createCreditRefusal,
    setCreateCreditRefusal,
    createFailure,
    setCreateFailure,
    createdSessionAuthority,
    composerRegionRef,
    createComposerFocusGen,
    composerAgent,
  } = choices;
  const {
    attachments,
    computeReady,
    setModel,
    setReasoningEffort,
    setLatencyMode,
    newSessionDraft,
    cannotStart,
  } = draftState;

  const busy = context.busy || submitting;
  const privateCreateUnavailable =
    (personalWorkspace && tenancyCapabilities === null) ||
    (!personalWorkspace &&
      draft.visibility === "private" &&
      tenancyCapabilities?.canCreatePrivate !== true);
  const selectedPolicyRow = findPickerRow(modelCatalog.rows, context.model);
  // Own subscriptions the organization's plan doesn't include: the chosen
  // model says so before Send, and anyone with one connected hears it once.
  const ownSubscriptionHeadsUp = useDismissedNotice(
    `ownSubscriptionPlan.${workspace?.accountId ?? "unknown"}`,
  );
  const ownSubscriptionNotice = ownSubscriptionPlanNotice({
    selected: selectedPolicyRow?.catalog,
    models: modelCatalog.models,
    headsUpDismissed: ownSubscriptionHeadsUp.dismissed || !workspace?.accountId,
  });
  const ownSubscriptionNoticeView = ownSubscriptionNotice ? (
    <div className="mt-6">
      <OwnSubscriptionPlanNotice
        plan={ownSubscriptionNotice.plan}
        workspaceId={workspaceId}
        canUpgrade={hasAccountPermission(
          context.accessContext,
          workspace?.accountId ?? "",
          "billing:manage",
        )}
        {...(ownSubscriptionNotice.dismissible
          ? { onDismiss: ownSubscriptionHeadsUp.dismiss }
          : {})}
      />
    </div>
  ) : null;
  // The signup answer picks the starters, and with them the heading and placeholder.
  const starterSet = signupStarterSet(
    context.authSession?.user.email,
    workspace?.accountId,
    context.managedSelfContext?.memberships.find(
      (membership) => membership.organizationId === workspace?.accountId,
    )?.signupUseCase,
  );
  const wording = NEW_CHAT_WORDING;
  // A refused start names its model until the next start or a dismissal; before
  // any Send, an uncovered model with free credit left for others does the same.
  const refusedCreate =
    createCreditRefusal?.workspaceId === workspaceId ? createCreditRefusal : null;
  const creditCoverageOptions = {
    selectedModel: context.model,
    preferredModel: modelCatalog.defaultSelection?.model,
  };
  const creditGap = refusedCreate
    ? creditRefusalGap(modelCatalog.rows, refusedCreate.model, creditCoverageOptions)
    : freeCreditGap(modelCatalog.rows, context.model, creditCoverageOptions);
  const noteCreditRefusal = (error: Error, request: { model?: string | undefined }): boolean => {
    const refusal = creditRefusalRecord(error, { workspaceId }, request.model ?? context.model);
    if (!refusal) return false;
    setCreateCreditRefusal(refusal);
    // Re-read funding so the notice and picker name what the credit covers now.
    void modelCatalog.refresh();
    return true;
  };
  // What this Send carries; a refused start stays visible until it changes.
  const sendSignature = newSessionSendSignature({
    text: message,
    model: context.model,
    reasoningEffort: context.reasoningEffort,
    latencyMode: context.latencyMode,
  });
  const createFailureMessage = visibleNewSessionCreateFailure(createFailure, {
    workspaceId,
    signature: sendSignature,
  });
  const currentSendSignature = useLatestCallback(() => sendSignature);
  // Any other refused start is shown under the composer instead of a toast:
  // the chat was never created, so nothing else would say why.
  const noteCreateFailure = (error: Error, sentSignature: string): boolean => {
    // A payment refusal keeps its own dialog.
    if (isPaymentRequiredError(error)) return false;
    const failure = newSessionCreateFailureRecord({
      workspaceId,
      sent: sentSignature,
      current: currentSendSignature(),
      message: composerSubmissionErrorMessage(t, error, true, showPurchasePrompts),
    });
    if (!failure) return false;
    setCreateFailure(failure);
    return true;
  };
  const chooseCoveredModel = (id: string) => {
    const row = findPickerRow(modelCatalog.rows, id);
    const choice = row
      ? coveredModelChoice(row, context.reasoningEffort, context.latencyMode)
      : null;
    if (!choice) return;
    setModelProvided(true);
    context.setModel(choice.model);
    context.setReasoningEffort(choice.effort);
    if (choice.latencyMode !== null) context.setLatencyMode(choice.latencyMode);
  };
  const newSessionPolicyValid = pickerPolicyRunnable(
    selectedPolicyRow,
    context.reasoningEffort,
    context.latencyMode,
  );
  const noRunnableModel =
    !modelCatalog.loading &&
    modelCatalog.rows.length > 0 &&
    !modelCatalog.rows.some((row) => row.selectable);
  const newSessionPolicyError =
    !modelCatalog.loading &&
    !newSessionPolicyValid &&
    !noRunnableModel &&
    selectedPolicyRow?.selectable
      ? "Choose a supported model, reasoning level, and speed."
      : null;
  // The server-resolved default comes first (saved workspace default, then a
  // connected subscription, then credits, then the deployment default); the
  // client ranking only covers a default that is itself unavailable.
  const pendingFallbackModel = useMemo(() => {
    if (modelCatalog.loading || newSessionDraft.loading) return null;
    if (findPickerRow(modelCatalog.rows, context.model)?.selectable) return null;
    const next = composerFallbackModel({
      selectedModel: context.model,
      models: modelCatalog.models,
      rows: modelCatalog.rows,
      defaultSelection: modelCatalog.defaultSelection,
    });
    return next && next.id !== context.model ? next : null;
  }, [
    context.model,
    modelCatalog.defaultSelection,
    modelCatalog.loading,
    modelCatalog.models,
    modelCatalog.rows,
    newSessionDraft.loading,
  ]);
  useEffect(() => {
    const next = pendingFallbackModel;
    if (!next) return;
    setModel(next.id);
    setReasoningEffort(next.effort);
    // The replacement keeps the speed only where it runs it (a Free ChatGPT
    // plan's GPT-6 Luna has no Ultrafast), so the swap never leaves a choice
    // that cannot send.
    const row = findPickerRow(modelCatalog.rows, next.id);
    const fitted = row ? coveredModelChoice(row, next.effort, context.latencyMode) : null;
    if (fitted?.latencyMode) setLatencyMode(fitted.latencyMode);
    // An automatic replacement is not the person's choice.
    setModelProvided((current) => (current === undefined ? current : false));
  }, [
    context.latencyMode,
    modelCatalog.rows,
    pendingFallbackModel,
    setLatencyMode,
    setModel,
    setReasoningEffort,
    setModelProvided,
  ]);
  // A chat started with an agent that has its own model or reasoning level
  // shows them until the person chooses another; leaving the agent returns
  // to the workspace default (see composerAgentModelStep).
  const agentModelAppliedRef = useRef(false);
  const composerAgentOwnModel = composerAgent.agent?.model ?? null;
  const composerAgentOwnEffort = composerAgent.agent?.reasoningEffort ?? null;
  useEffect(() => {
    if (modelCatalog.loading || newSessionDraft.loading) return;
    const step = composerAgentModelStep({
      agent:
        composerAgentOwnModel || composerAgentOwnEffort
          ? { model: composerAgentOwnModel, reasoningEffort: composerAgentOwnEffort }
          : null,
      agentLoading: composerAgent.loading,
      modelProvided,
      rows: modelCatalog.rows,
      current: { model: context.model, effort: context.reasoningEffort },
      defaultSelection: modelCatalog.defaultSelection,
      applied: agentModelAppliedRef.current,
    });
    agentModelAppliedRef.current = step.applied;
    if (!step.set) return;
    setModel(step.set.row.id);
    setReasoningEffort(step.set.effort);
    // Keep the speed only where the model runs it, as any other swap does.
    const fitted = coveredModelChoice(step.set.row, step.set.effort, context.latencyMode);
    if (fitted?.latencyMode) setLatencyMode(fitted.latencyMode);
  }, [
    composerAgent.loading,
    composerAgentOwnEffort,
    composerAgentOwnModel,
    context.latencyMode,
    context.model,
    context.reasoningEffort,
    modelCatalog.defaultSelection,
    modelCatalog.loading,
    modelCatalog.rows,
    modelProvided,
    newSessionDraft.loading,
    setLatencyMode,
    setModel,
    setReasoningEffort,
  ]);
  const codexConnected = modelCatalog.models.some(
    (candidate) =>
      candidate.provider === "codex-subscription" &&
      candidate.credentialReadiness.status === "ready",
  );
  // Send's one guard: its enabled state, the early-Send hold, the guard Send
  // runs and the visible line below the composer all read it.
  useAccessRecheck(cannotStart, context.refreshPrincipalAccess);
  const sendState: NewSessionSendState = {
    noPermission: cannotStart,
    created: createdSessionAuthority !== null,
    draftLoading: newSessionDraft.loading,
    catalogLoading: modelCatalog.loading,
    catalogFailed: Boolean(modelCatalog.error),
    replacingModel: pendingFallbackModel !== null,
    policyValid: newSessionPolicyValid,
    anyModelSelectable: modelCatalog.rows.some((row) => row.selectable),
    selectedModelNotConnected: Boolean(
      selectedPolicyRow &&
      selectedPolicyRow.billingClass !== "opengeni_credits" &&
      selectedPolicyRow.catalog.credentialReadiness.status !== "ready",
    ),
    selectedModelSelectable: selectedPolicyRow?.selectable === true,
    // Null capabilities only mean the request is still in flight.
    privateSessionLoading:
      tenancyCapabilities === null && (personalWorkspace || draft.visibility === "private"),
    privateSessionUnavailable: privateCreateUnavailable,
    toolsLoading: !context.workspaceMcpCatalogReady || personalResourceCatalogRefreshPending,
    accountsLoading: connectionAccounts.loading,
    accountsFailed: connectionAccounts.error !== null,
    accountChoice: connectionAccounts.requiresAccountChoice,
    resourcesLoading:
      fixedResourceCatalogEnabled && (rigs.loading || !personalResourceEligibilitySettled),
    resourcesResolved: fixedResourceSelection.selectionResolved,
    uploadPending: attachments.hasUnresolved,
    computeLoading: draft.compute.kind === "machine" && fleet.loading,
    computeReady,
    // A chosen agent that hasn't loaded, or can't start a chat here, never
    // becomes an ordinary chat.
    agentLoading: composerAgent.loading,
    agentBlocked: composerAgent.blocker !== null,
  };
  const sendBlocker = getNewSessionSendBlocker(sendState);
  // Voice skips the connected-tool accounts; its control and URL launch read
  // the same guard so a voice start can't be dropped silently either.
  const voiceSendBlocker = getNewSessionSendBlocker({ ...sendState, voice: true });
  const startBlocker = newSessionStartBlockerReason(sendBlocker);
  useEffect(() => {
    const record = () => {
      if (startBlocker)
        captureAnalyticsEvent("session_start_blocker_viewed", {
          workspace_id: workspaceId,
          reason: startBlocker,
        });
    };
    record();
    window.addEventListener(ANALYTICS_COLLECTION_ENABLED_EVENT, record);
    return () => window.removeEventListener(ANALYTICS_COLLECTION_ENABLED_EVENT, record);
  }, [startBlocker, workspaceId]);
  // Shared with the bar start control and the mobile “+ → Voice model” panel.
  const voiceSelection = useRealtimeModelSelection({
    client: context.client,
    workspaceId,
    codexConnected,
  });

  useEffect(() => {
    if (createComposerFocusGen === 0 || newSessionDraft.loading) return;
    const textarea = composerRegionRef.current?.querySelector("textarea");
    if (!textarea || textarea.disabled) return;
    textarea.focus();
  }, [createComposerFocusGen, newSessionDraft.loading, composerRegionRef]);

  return {
    busy,
    selectedPolicyRow,
    ownSubscriptionNotice,
    ownSubscriptionNoticeView,
    starterSet,
    wording,
    refusedCreate,
    creditGap,
    noteCreditRefusal,
    createFailureMessage,
    noteCreateFailure,
    chooseCoveredModel,
    newSessionPolicyValid,
    newSessionPolicyError,
    codexConnected,
    sendState,
    sendBlocker,
    voiceSendBlocker,
    startBlocker,
    voiceSelection,
  };
}

export type NewChatReadiness = ReturnType<typeof useNewChatReadiness>;

/** The accounts notice below the new-chat composer explains these itself. */
export const NEW_SESSION_EXPLAINED_BLOCKERS = ["accounts", "account_choice"] as const;
