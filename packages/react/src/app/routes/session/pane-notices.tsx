import { type Dispatch, type SetStateAction, Suspense, useState } from "react";
import { explicitMachineConsent } from "../../../machine-request-model";
import { machineDisplayName } from "../../../sandbox-label-model";
import { ToolActionReviewDetails } from "../../../session-ui";
import { apiErrorFacts, userErrorText } from "../../../ui/api-error";
import type { AppContextValue } from "../../app-context";
import { FailureRecoveryBoundary } from "../../components/session/failure-recovery-boundary";
import { useAnswerNotUsedNotice } from "../../components/session/answer-not-used-notice";
import { ModelRecoveryNotice } from "../../components/session/model-recovery-notice";
import { t } from "../../lib/console-text";
import { connectableSubscriptions, isDeploymentFreeModel } from "../../lib/deployment-free-model";
import { MACHINE_ACCESS_REQUIRED_CODE } from "../../lib/failed-session-copy";
import { creditRefusalGap } from "../../lib/free-credit-gap";
import type { CreditRefusalRecord } from "../../lib/model-access";
import { currentModelRecovery } from "../../lib/model-recovery";
import { machineUseMessage } from "../../lib/move-chat-to-machine";
import { hasAccountPermission, hasWorkspacePermission } from "../../lib/permissions";
import { needsSandboxRecoveryCheck } from "../../lib/sandbox-failure";
import { timelineShowsFailure } from "../../lib/timeline-failure-owner";
import type { WorkspaceModelCatalogState } from "../../lib/use-workspace-model-catalog";
import {
  LazyCreditRefusalNotice,
  LazyCreditTopupPrompt,
  LazyFailedSessionBanner,
} from "./lazy-parts";
import type { PaneApprovals } from "./pane-approvals";
import type { PaneDelivery } from "./pane-delivery";
import type { PaneModelChoice } from "./pane-model-choice";
import type { SessionChatPaneProps } from "./pane-search";
import type { PaneSending } from "./pane-sending";
import type { PaneTools } from "./pane-tools";
import type { PaneUsage } from "./pane-usage";

/** Notices above the composer: credit, a refused machine, a failed turn and its recovery. */
export function usePaneNotices({
  approvals,
  tools,
  sending,
  modelChoice,
  delivery,
  usage,
  props,
  context,
  phoneTouch,
  modelCatalog,
  readOnlyArchive,
  terminal,
  creditRefusal,
  setCreditRefusal,
}: {
  approvals: PaneApprovals;
  tools: PaneTools;
  sending: PaneSending;
  modelChoice: PaneModelChoice;
  delivery: PaneDelivery;
  usage: PaneUsage;
  props: SessionChatPaneProps;
  context: AppContextValue;
  phoneTouch: boolean;
  modelCatalog: WorkspaceModelCatalogState;
  readOnlyArchive: {
    state: "archived" | "archiving";
    archivedAt: string | null;
    restoring?: true | undefined;
  } | null;
  terminal: boolean;
  creditRefusal: CreditRefusalRecord<{ sessionId: string }> | null;
  setCreditRefusal: Dispatch<SetStateAction<CreditRefusalRecord<{ sessionId: string }> | null>>;
}) {
  const { reviewDetails, setReviewDetails, loadToolReviewDetails } = approvals;
  const {
    machineAccess,
    runsOn,
    readChatSendContext,
    runsOnActiveMachineConsent,
    runsOnCanMessage,
  } = tools;
  const { composerSendBlocker, workspaceAccountId, canBuyCredits, composer } = sending;
  const {
    composerPolicy,
    pendingRetryInput,
    failureTurnId,
    retryHasRetainedTurn,
    retryFailedSession,
    hasComposerPolicy,
    modelPickerDisabled,
    canChooseRecoveryModel,
    stopRefusal,
    creditGap,
    failureFallback,
    chooseCoveredModel,
  } = modelChoice;
  const {
    acceptedClientEventIds,
    optimisticMessages,
    failedOptimisticMessageCount,
    admissionControl,
    timelineWithStartup,
  } = delivery;
  const { workspacePermissions, codexUsageChoice } = usage;

  const [creditTopupOpen, setCreditTopupOpen] = useState(false);
  const openCreditTopup = canBuyCredits ? () => setCreditTopupOpen(true) : undefined;
  // Opened beside an own-key refusal, the top-up hides coupons: their credit
  // can't pay the own-key fee.
  const topupRefusal =
    ((creditRefusal?.sessionId === props.session.id ? creditRefusal.code : null) ?? stopRefusal) ===
    "byok_paid_credit_required"
      ? "byok_paid_credit_required"
      : null;
  const creditTopupPrompt =
    canBuyCredits && workspaceAccountId ? (
      <Suspense fallback={null}>
        {creditTopupOpen ? (
          <LazyCreditTopupPrompt
            purpose="topup"
            refusalCode={topupRefusal}
            open
            workspaceId={props.session.workspaceId}
            accountId={workspaceAccountId}
            canBuyCredits
            onOpenChange={setCreditTopupOpen}
            beforeLeave={composer.flushDraft}
          />
        ) : null}
      </Suspense>
    ) : null;
  const canConnectModel = hasWorkspacePermission(
    context.accessContext,
    props.session.workspaceId,
    "connections:write",
  );
  // The turn was refused because this chat isn't allowed on its owner's
  // machine. Only the owner, viewing a chat that runs on that machine, can
  // allow it: Allow sends their consent for this chat with a message that
  // picks the work up again, like an ordinary Send.
  const allowFailedMachine =
    props.failure?.failureCode === MACHINE_ACCESS_REQUIRED_CODE &&
    runsOnCanMessage &&
    runsOnActiveMachineConsent &&
    runsOn.activeMachine
      ? {
          consent: explicitMachineConsent(runsOnActiveMachineConsent, machineAccess),
          machineName: machineDisplayName(t, runsOn.activeMachine),
        }
      : null;
  const allowMachine = allowFailedMachine
    ? {
        machineName: allowFailedMachine.machineName,
        onAllow: async (): Promise<string | null> => {
          const chat = readChatSendContext();
          if (chat.blocked) return chat.blocked;
          if (chat.awaitingHuman) return "Answer the question above first.";
          try {
            await context.client.sendMessage(props.session.workspaceId, props.session.id, {
              text: `${machineUseMessage(allowFailedMachine.machineName)} Continue where you left off.`,
              ...chat.extras,
              personalResourceAttachment: allowFailedMachine.consent,
              clientEventId: crypto.randomUUID(),
            });
            return null;
          } catch (failure) {
            return userErrorText(failure, "Try again.");
          } finally {
            await Promise.allSettled([props.onReloadSession(), props.queue.refresh()]);
          }
        },
      }
    : undefined;
  // A guided setup's review sends its changed choices as an ordinary message.
  const sendAgentSetupChange = async (text: string): Promise<string | null> => {
    const chat = readChatSendContext();
    if (chat.blocked) return chat.blocked;
    if (chat.awaitingHuman) return "Answer the question above first.";
    try {
      await context.client.sendMessage(props.session.workspaceId, props.session.id, {
        text,
        ...chat.extras,
        clientEventId: crypto.randomUUID(),
      });
      return null;
    } catch (failure) {
      return userErrorText(failure, "Try again.");
    } finally {
      await Promise.allSettled([props.onReloadSession(), props.queue.refresh()]);
    }
  };
  // An archived chat is read-only: there is nothing to retry or recover.
  const failureRecovery =
    !props.hasNewer &&
    !readOnlyArchive &&
    props.failure &&
    (props.session.status === "failed" ||
      (props.creditExhausted && props.session.status === "idle")) ? (
      <FailureRecoveryBoundary key={props.session.id} fallback={failureFallback}>
        <Suspense fallback={failureFallback}>
          <LazyFailedSessionBanner
            key={props.session.id}
            sessionId={props.session.id}
            failure={props.failure}
            shownInTimeline={timelineShowsFailure(timelineWithStartup, {
              failureEventId: props.failure.failureEventId,
              turnId: failureTurnId,
            })}
            analyticsKey={
              props.failure.failureEventId ??
              `${props.session.id}:${props.failure.failedAt ?? "unknown"}`
            }
            canChooseModel={canChooseRecoveryModel}
            codexUsage={codexUsageChoice}
            allowMachine={allowMachine}
            hasModelPicker={hasComposerPolicy}
            freeModel={isDeploymentFreeModel(modelCatalog.rows, props.session.model)}
            subscriptions={connectableSubscriptions(context.clientConfig.models)}
            modelChanged={Boolean(composerPolicy && composerPolicy.model !== props.session.model)}
            creditExhausted={props.creditExhausted}
            creditRefusal={stopRefusal}
            freeCreditGap={creditGap}
            onChooseModel={chooseCoveredModel}
            workspaceId={props.session.workspaceId}
            canBuyCredits={canBuyCredits}
            onAddCredits={openCreditTopup}
            canConnectModel={canConnectModel}
            sandboxRecovery={
              needsSandboxRecoveryCheck(props.session, props.failure.structuralSandboxFailure)
                ? {
                    client: context.client,
                    workspaceId: props.session.workspaceId,
                    sessionId: props.session.id,
                    canControl: workspacePermissions.includes("sessions:control"),
                  }
                : undefined
            }
            actions={{
              failureId: props.failure.failureEventId,
              retryInput: pendingRetryInput,
              composerBlocker: composerSendBlocker(),
              onRetry: async () => {
                if (
                  composer.hasDraftContent() ||
                  composerSendBlocker() ||
                  !props.failure?.failureEventId ||
                  !retryHasRetainedTurn ||
                  !composerPolicy ||
                  !workspacePermissions.includes("sessions:control") ||
                  admissionControl.state === "paused"
                )
                  return false;
                try {
                  return await retryFailedSession(props.failure.failureEventId, composerPolicy);
                } finally {
                  await Promise.allSettled([props.onReloadSession(), props.queue.refresh()]);
                }
              },
              retryBlocker: !workspacePermissions.includes("sessions:control")
                ? "permission"
                : admissionControl.state === "paused"
                  ? "paused"
                  : composer.hasDraftContent()
                    ? "draft"
                    : failedOptimisticMessageCount > 0
                      ? "unsent"
                      : (optimisticMessages ?? []).some(
                            (message) => !acceptedClientEventIds.has(message.clientEventId),
                          )
                        ? "delivery"
                        : props.session.activeTurnId !== null || props.queue.queue.length > 0
                          ? "queued"
                          : composer.sending ||
                              composer.draftLoading ||
                              !hasComposerPolicy ||
                              !retryHasRetainedTurn ||
                              !props.failure.failureEventId
                            ? "loading"
                            : null,
            }}
          />
        </Suspense>
      </FailureRecoveryBoundary>
    ) : null;
  // A refused Send names its model, the models the credit still covers, and the
  // next step above the composer. The credit-stop banner already says this.
  const sessionCreditRefusal =
    creditRefusal?.sessionId === props.session.id &&
    !terminal &&
    !(failureRecovery && props.creditExhausted)
      ? creditRefusal
      : null;
  // The plain refusal text shows while the notice chunk loads or if it fails.
  const creditRefusalFallback = sessionCreditRefusal ? (
    <p role="alert" className="px-1.5 text-sm text-og-fg-muted">
      {apiErrorFacts(sessionCreditRefusal.message).serverMessage ?? sessionCreditRefusal.message}
    </p>
  ) : null;
  const creditRefusalNotice = sessionCreditRefusal ? (
    <FailureRecoveryBoundary key={props.session.id} fallback={creditRefusalFallback}>
      <Suspense fallback={creditRefusalFallback}>
        <LazyCreditRefusalNotice
          gap={creditRefusalGap(modelCatalog.rows, sessionCreditRefusal.model, {
            selectedModel: composerPolicy?.model,
            preferredModel: modelCatalog.defaultSelection?.model,
          })}
          message={sessionCreditRefusal.message}
          refusalCode={sessionCreditRefusal.code}
          workspaceId={props.session.workspaceId}
          accountId={workspaceAccountId}
          canReadBilling={
            Boolean(workspaceAccountId) &&
            hasAccountPermission(context.accessContext, workspaceAccountId ?? "", "billing:read")
          }
          canBuyCredits={canBuyCredits}
          canConnectModel={canConnectModel}
          continuing
          onChooseModel={modelPickerDisabled ? undefined : chooseCoveredModel}
          onAddCredits={openCreditTopup}
          onDismiss={() => setCreditRefusal(null)}
        />
      </Suspense>
    </FailureRecoveryBoundary>
  ) : null;

  const modelRecovery = props.hasNewer
    ? null
    : currentModelRecovery({ ...props.session, effectiveControl: admissionControl }, props.events);
  // Above the status row, or inside it on a phone (under the floating chips).
  const modelRecoveryNotice = modelRecovery ? (
    <ModelRecoveryNotice recovery={modelRecovery} inRow={phoneTouch} />
  ) : null;

  const answerNotUsed = useAnswerNotUsedNotice(props.session.id, props.humanInput, phoneTouch);

  const reviewDetailPane = reviewDetails ? (
    <div className="min-h-0 flex-1 overflow-y-auto" data-workspace-scroll-owner="self-managed">
      <ToolActionReviewDetails
        key={reviewDetails.review.id + reviewDetails.path}
        review={reviewDetails.review}
        path={reviewDetails.path}
        load={loadToolReviewDetails}
        onBack={() => {
          const { review, path, origin } = reviewDetails;
          setReviewDetails(null);
          requestAnimationFrame(() => {
            const selector = `[data-approval-id="${CSS.escape(review.id)}"]${origin ? `[data-review-origin="${CSS.escape(origin)}"]` : ""} button[data-review-path="${CSS.escape(path)}"]`;
            document.querySelector<HTMLElement>(selector)?.focus();
          });
        }}
      />
    </div>
  ) : null;

  return {
    creditTopupPrompt,
    sendAgentSetupChange,
    failureRecovery,
    creditRefusalNotice,
    modelRecoveryNotice,
    ...answerNotUsed,
    reviewDetailPane,
  };
}

export type PaneNotices = ReturnType<typeof usePaneNotices>;
