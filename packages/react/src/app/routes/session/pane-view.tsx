import type { ChatClient } from "@opengeni/sdk";
import { Loader2Icon, MessagesSquareIcon } from "lucide-react";
import { type Dispatch, Fragment, type RefObject, type SetStateAction, createElement } from "react";
import { AuthNeededRow } from "../../../components/auth-needed-row";
import { LazyPart } from "../../../components/lazy-part";
import type { OpenGeniLinkResolver } from "../../../components/open-geni-links";
import {
  InteractiveAnswerProvider,
  type InteractiveAnswerStore,
} from "../../../interactive-answer-model";
import { inertProps } from "../../../lib/inert";
import { approvalsDecidable } from "../../../session";
import {
  sessionAdmissionNeedsDifferentMachine,
  sessionAdmissionReason,
} from "../../../session-admission-model";
import { sessionTurnKeepsRunControl } from "../../../session-status-model";
import {
  ApprovalSurface,
  KnowledgeActivityProvider,
  LearningRefusalActionsProvider,
  MessageTimeline,
  OpenGeniLinkProvider,
  SessionChrome,
  ToolReviewHistoryProvider,
} from "../../../session-ui";
import { LightboxProvider, timelineLivePause } from "../../../timeline";
import { CardRequiredPresentationProvider } from "../../../timeline/card-required-row";
import type {
  RetainedArtifactLoader,
  RetainedScreenshotLoader,
  VideoArtifactPlaybackLoader,
} from "../../../timeline/registry";
import { TimelineStoppingProvider } from "../../../timeline/stopping";
import { Button } from "../../../ui/button";
import { EmptyState } from "../../../ui/empty-state";
import type { AppContextValue } from "../../app-context";
import { ConsoleComposer } from "../../components/Composer";
import { LoadingPanel, ProblemPanel } from "../../components/common";
import { FollowUpRepositoryMenuBody } from "../../components/follow-up-repository-picker";
import { PersonalResourceAttachmentSurface } from "../../components/personal-resource-attachment-surface";
import { ModelPicker } from "../../components/pickers";
import {
  SessionSecretsMenuBody,
  sessionSecretsSummary,
} from "../../components/secrets/session-secrets-panel";
import { TerminalSessionArchive, TerminalSessionBanner } from "../../components/session/banners";
import { ChatViewportFileDropTarget } from "../../components/session/chat-viewport-file-drop-target";
import {
  SessionMachinePickerAction,
  SessionRunsOnMenuBody,
} from "../../components/session/sandbox-switcher";
import {
  SessionAdmissionNotice,
  allowMachineForChat,
  recheckSessionAdmission,
} from "../../components/session/session-admission-notice";
import { SessionInterventionNotice } from "../../components/session/session-interventions";
import { SessionMachineAccessNotice } from "../../components/session/session-machine-access-notice";
import { ReadOnlySessionNotice } from "../../components/session/session-retention";
import { WorkspaceComposerPlus as ComposerMobilePlus } from "../../components/workspace-composer-plus";
import { CONSOLE_TIMELINE_ALLOWANCE_LABELS } from "../../lib/allowance-labels";
import { chatLearningScope } from "../../lib/chat-learning-scope";
import { followWorkspaceConnectorPolicy } from "../../lib/composer-connectors";
import { chatComposerPlaceholder } from "../../lib/failed-session-copy";
import type { NavigateFunction } from "../../lib/navigation";
import { canConnectAntigravity, canConnectCursor } from "../../lib/permissions";
import { secretSaveTargets } from "../../lib/secrets-ui";
import { sessionInputWait } from "../../lib/session-rail";
import { toast } from "../../lib/toast";
import type { WorkspaceModelCatalogState } from "../../lib/use-workspace-model-catalog";
import { cn } from "../../lib/utils";
import {
  AgentSetupReview,
  ConversationFind,
  DescendantRequests,
  HumanInputSurface,
  LazyCodexRealtimeControl,
  MessageForkDialog,
  SessionCommands,
  SessionPersonalInstructions,
  SessionSkillReviews,
  SubagentTree,
} from "./lazy-parts";
import { ChatCards, useChatCards } from "./chat-cards";
import type { PendingApproval } from "../../../approvals";
import { SessionAccessEndedNotice } from "../../components/session/session-admin-access";
import type { PaneApprovals } from "./pane-approvals";
import type { PaneDelivery } from "./pane-delivery";
import type { PaneLaunch } from "./pane-launch";
import type { PaneMessageRendering } from "./pane-messages";
import type { PaneModelChoice } from "./pane-model-choice";
import type { PaneNotices } from "./pane-notices";
import type { PaneSearch, SessionChatPaneProps } from "./pane-search";
import type { PaneSending } from "./pane-sending";
import type { PaneTools } from "./pane-tools";
import type { PaneUsage } from "./pane-usage";

/** One empty list, so a chat with nothing waiting never re-renders for it. */
const NO_APPROVALS: PendingApproval[] = [];

/** One object for every render: a new one would redraw the whole conversation. */
const TURN_SUMMARY = { rolling: true };

/** The chat itself. */
export function SessionChatPaneView({
  search,
  approvals,
  tools,
  launchSetup,
  sending,
  modelChoice,
  delivery,
  usage,
  rendering,
  notices,
  props,
  chatPaneNavigate,
  showMessageRepositories,
  setPanelRoot,
  context,
  navigate,
  resolveLink,
  narrowPanel,
  gutter,
  phoneTouch,
  statusRowRef,
  shortOfRoom,
  realtimeClient,
  momentSequence,
  modelCatalog,
  computeLabel,
  loadRetainedScreenshot,
  loadRetainedArtifact,
  loadVideoArtifactPlayback,
  readOnlyArchive,
  cancelled,
  terminal,
  answerStore,
  composerRegionRef,
  modelPickerSession,
  setModelPickerSession,
  simplifiedInterface,
}: {
  search: PaneSearch;
  approvals: PaneApprovals;
  tools: PaneTools;
  launchSetup: PaneLaunch;
  sending: PaneSending;
  modelChoice: PaneModelChoice;
  delivery: PaneDelivery;
  usage: PaneUsage;
  rendering: PaneMessageRendering;
  notices: PaneNotices;
  props: SessionChatPaneProps;
  chatPaneNavigate: NavigateFunction;
  showMessageRepositories: boolean;
  setPanelRoot: Dispatch<SetStateAction<HTMLDivElement | null>>;
  context: AppContextValue;
  navigate: NavigateFunction;
  resolveLink: OpenGeniLinkResolver;
  narrowPanel: boolean;
  gutter: string;
  phoneTouch: boolean;
  statusRowRef: (node: HTMLElement | null) => void;
  shortOfRoom: boolean;
  realtimeClient: ChatClient;
  momentSequence: number | undefined;
  modelCatalog: WorkspaceModelCatalogState;
  computeLabel: string;
  loadRetainedScreenshot: RetainedScreenshotLoader;
  loadRetainedArtifact: RetainedArtifactLoader;
  loadVideoArtifactPlayback: VideoArtifactPlaybackLoader;
  readOnlyArchive: {
    state: "archived" | "archiving";
    archivedAt: string | null;
    restoring?: true | undefined;
  } | null;
  cancelled: boolean;
  terminal: boolean;
  answerStore: InteractiveAnswerStore | undefined;
  composerRegionRef: RefObject<HTMLDivElement | null>;
  modelPickerSession: string | null;
  setModelPickerSession: Dispatch<SetStateAction<string | null>>;
  simplifiedInterface: boolean;
}) {
  const {
    findOpen,
    findMounted,
    findFocusRevision,
    activeSearchTarget,
    setActiveSearchTarget,
    closeFind,
  } = search;
  const {
    agentsSignal,
    onSubSessionResumingChange,
    waitingSubSessions,
    sessionInterventions,
    ownInterventions,
    codexConnected,
    voiceActive,
    onVoiceActiveChange,
    callLive,
    onCallLiveChange,
    selectedApprovalId,
    setSelectedApprovalId,
    reviewDetails,
    loadToolReview,
    loadRecordedToolReview,
    viewToolReviewDetails,
    decideApproval,
    adminAccess,
    standingApproval,
    timelineRef,
    needsYou,
    needsYouIds,
  } = approvals;
  const chatCards = useChatCards(props.session.id, needsYouIds);
  const {
    attachments,
    composerAttachments,
    repositories,
    firstPartyToolOptions,
    selectableSessionMcpServers,
    durableToolSelection,
    durableToolsSnapshot,
    durableToolsHydrated,
    durableToolsSaving,
    durableToolsError,
    setConnectorCustomizingOverride,
    runsOn,
    machineAccess,
    sharedChat,
    showMachineAccess,
    connectionAccounts,
    moveSavedMessage,
    moveRunsOn,
  } = tools;
  const { renderAuthNeeded, connectorCustomizing, applyDurableToolPolicy, saveDurableToolPolicy } =
    launchSetup;
  const {
    loadSkillReview,
    personalAttachment,
    composerLocked,
    showPurchasePrompts,
    canBuyCredits,
    composer,
    queuedRecall,
  } = sending;
  const {
    pendingRetryInput,
    hasComposerPolicy,
    modelPickerDisabled,
    stopRefusal,
    bannerFailureIds,
    creditGap,
    model,
    reasoningEffort,
    latencyMode,
    renderCardRequired,
    cardContinue,
    composerPolicyError,
    composerDelivery,
    unavailableModelNotice,
  } = modelChoice;
  const {
    sendBlockerNotice,
    usageLimitTreeActive,
    usageLimitNotice,
    timelineStopping,
    repositoryPickerProps,
    admissionControl,
    admissionRefreshRequired,
    pinnedConnectionCard,
  } = delivery;
  const {
    timelineItems,
    timelineEmptyStateCopy,
    workspacePermissions,
    usageModelSwitch,
    codexUsageNotice,
    pinnedAccountWaitNotice,
    ownAccountWaitNotice,
    modelSwitchHeadsUp,
    ownLoginsHeadsUp,
  } = usage;
  const {
    sessionSecrets,
    secretsView,
    renderMessageSender,
    commandContext,
    forkEventId,
    setForkEventId,
    renderMessageActions,
    renderMessageText,
  } = rendering;
  const {
    creditTopupPrompt,
    sendAgentSetupChange,
    failureRecovery,
    creditRefusalNotice,
    modelRecoveryNotice,
    answerNotUsedNotice,
    showAnswerNotUsed,
    reviewDetailPane,
    humanInputError,
  } = notices;

  return createElement(
    Fragment,
    null,
    reviewDetailPane,
    creditTopupPrompt,
    createElement(
      "div",
      {
        className: reviewDetails ? "hidden" : "contents",
        ...inertProps(Boolean(reviewDetails)),
        ...(props.placement === "panel" ? { ref: setPanelRoot } : {}),
      },
      createElement(
        LightboxProvider,
        null,
        <ChatViewportFileDropTarget
          data-workspace-scroll-owner="self-managed"
          enabled={!terminal && context.clientConfig.fileUploads.enabled === true}
          onFiles={attachments.addFiles}
        >
          {findMounted ? (
            <LazyPart fallback={null}>
              <ConversationFind
                workspaceId={props.session.workspaceId}
                sessionId={props.session.id}
                open={findOpen}
                focusRevision={findFocusRevision}
                initial={props.searchTarget}
                showBackToSessionSearch={props.searchTarget.searchOrigin === "session-search"}
                onClose={closeFind}
                onTarget={setActiveSearchTarget}
                onJump={props.onJumpToSequence}
              />
            </LazyPart>
          ) : null}
          {cancelled ? (
            <div className={cn("mx-auto w-full max-w-3xl pt-6", gutter)}>
              <TerminalSessionBanner session={props.session} onNewSession={props.onNewSession} />
              <TerminalSessionArchive session={props.session} eventCount={props.timeline.length} />
            </div>
          ) : readOnlyArchive ? (
            <div className={cn("mx-auto w-full max-w-3xl pt-6", gutter)}>
              <ReadOnlySessionNotice
                session={props.session}
                onContinue={props.onContinueInNewSession}
                onRestore={props.onRestoreArchived}
              />
            </div>
          ) : null}
          {
            <>
              <div
                ref={timelineRef}
                data-testid="session-timeline"
                className="min-h-0 min-w-0 flex-1"
              >
                <CardRequiredPresentationProvider render={renderCardRequired}>
                  <LearningRefusalActionsProvider onOpen={props.onLearningRefusalOpen}>
                    <KnowledgeActivityProvider
                      onInspect={props.onMemoryClick}
                      onRetryFile={(fileId) =>
                        composer.send(
                          `Retry searchable source preparation for attached file ${fileId}. Use knowledge_retain_file and report its result.`,
                        )
                      }
                      retryDisabled={
                        composer.hasDraftContent() ||
                        composer.sending ||
                        composer.draftLoading ||
                        !hasComposerPolicy
                      }
                    >
                      <ToolReviewHistoryProvider
                        events={props.events}
                        load={loadRecordedToolReview}
                        onViewDetails={viewToolReviewDetails}
                      >
                        <InteractiveAnswerProvider
                          send={composer.send}
                          scope={props.session.id}
                          store={answerStore}
                          readOnly={terminal}
                        >
                          <TimelineStoppingProvider value={timelineStopping}>
                            <MessageTimeline
                              resolveLink={resolveLink}
                              followOwnSend={props.followOwnSend}
                              showMessageRepositories={showMessageRepositories}
                              artifactScope={{
                                client: context.client,
                                workspaceId: props.session.workspaceId,
                                sessionId: props.session.id,
                              }}
                              renderMessageSender={renderMessageSender}
                              allowanceExhaustedLabels={CONSOLE_TIMELINE_ALLOWANCE_LABELS}
                              presentedFailureEventIds={
                                failureRecovery ? bannerFailureIds : undefined
                              }
                              trailingState={
                                <>
                                  {/* Recovery follows the failed request, only in the latest history window.
                        Credit exhaustion also surfaces on idle sessions. */}
                                  {failureRecovery}
                                  {/* The pause's other approvals stay up while a decision
                        resumes the turn: deciding them never waits for it. */}
                                  {pinnedConnectionCard ? (
                                    <div className="pb-1" data-pinned-connection-card="">
                                      {renderAuthNeeded(pinnedConnectionCard) ?? (
                                        <AuthNeededRow
                                          item={pinnedConnectionCard}
                                          onReconnect={props.onReconnect}
                                          resolveProviderLogo={props.connectionLogos.forDomain}
                                        />
                                      )}
                                    </div>
                                  ) : null}
                                  {/* Also with nothing waiting: it says when a version of
                        the person's own wasn't sent. */}
                                  <ApprovalSurface
                                    unsentEditsScope={props.session.id}
                                    approvals={
                                      approvalsDecidable(props.session.status)
                                        ? props.approvals
                                        : NO_APPROVALS
                                    }
                                    selectedApprovalId={selectedApprovalId}
                                    onSelectedApprovalChange={setSelectedApprovalId}
                                    loadReview={loadToolReview}
                                    onViewDetails={viewToolReviewDetails}
                                    onAllowAccess={props.onAllowAccess}
                                    accessAllowedIn="here"
                                    onApprove={(approval, answer) =>
                                      decideApproval(approval.id, "approve", answer)
                                    }
                                    onApproveEdited={(approval, edits) =>
                                      decideApproval(approval.id, "approve", undefined, edits)
                                    }
                                    onReject={(approval) => decideApproval(approval.id, "reject")}
                                    standingApproval={standingApproval}
                                  />
                                  <LazyPart fallback={null}>
                                    <SessionSkillReviews
                                      key={`${context.accessContext.subjectId}:${props.session.workspaceId}:${props.session.id}`}
                                      context={context}
                                      workspaceId={props.session.workspaceId}
                                      sessionId={props.session.id}
                                      events={props.events}
                                    />
                                  </LazyPart>
                                  <LazyPart fallback={null}>
                                    <SessionPersonalInstructions
                                      key={`${context.accessContext.subjectId}:${props.session.workspaceId}:${props.session.id}`}
                                      context={context}
                                      workspaceId={props.session.workspaceId}
                                      events={props.events}
                                      onOpenInstructions={() =>
                                        void chatPaneNavigate({
                                          to: "/workspaces/$workspaceId/state",
                                          params: { workspaceId: props.session.workspaceId },
                                          search: {
                                            view: "instructions",
                                            instructions: "personal",
                                          },
                                        })
                                      }
                                    />
                                  </LazyPart>
                                  {props.session.metadata?.agentSetup && !readOnlyArchive ? (
                                    <LazyPart fallback={null}>
                                      <AgentSetupReview
                                        key={`${context.accessContext?.subjectId ?? ""}:${props.session.id}`}
                                        session={props.session}
                                        events={props.events}
                                        onSend={sendAgentSetupChange}
                                      />
                                    </LazyPart>
                                  ) : null}
                                  {props.humanInput.requests.length > 0 &&
                                  props.session.status === "requires_action" ? (
                                    <div className="pb-1" data-human-input-timeline-surface="">
                                      <LazyPart
                                        fallback={<LoadingPanel label="Loading questions…" />}
                                      >
                                        <HumanInputSurface
                                          loadSkillReview={loadSkillReview}
                                          allowedSaveTo={secretSaveTargets(
                                            context.accessContext,
                                            props.session.workspaceId,
                                          )}
                                          requests={props.humanInput.requests}
                                          respondingRequestId={props.humanInput.respondingRequestId}
                                          error={humanInputError}
                                          onSubmit={async (requestId, response) => {
                                            // A failed send resolves null. Reject so the card
                                            // keeps what was typed (including a secret) to retry.
                                            if (
                                              !(await props.humanInput.respond(requestId, response))
                                            ) {
                                              throw new Error(
                                                "Your answer wasn't sent. Try again.",
                                              );
                                            }
                                          }}
                                        />
                                      </LazyPart>
                                    </div>
                                  ) : null}
                                </>
                              }
                              turnSummary={TURN_SUMMARY}
                              key={props.session.id}
                              className="h-full"
                              floatingControls={phoneTouch}
                              items={timelineItems}
                              searchTarget={activeSearchTarget}
                              focusSequence={momentSequence}
                              events={props.events}
                              status={props.session.status}
                              pause={timelineLivePause(admissionControl)}
                              computeLabel={computeLabel}
                              renderMessageText={renderMessageText}
                              renderMessageActions={renderMessageActions}
                              onAnnotate={composer.addAnnotation}
                              draftAnnotations={composer.annotations}
                              onDraftAnnotationSelect={composer.requestAnnotationReview}
                              onOpenSession={props.onOpenSession}
                              resolveSessionTitle={props.resolveSessionTitle}
                              onMemoryClick={props.onMemoryClick}
                              onReconnect={props.onReconnect}
                              renderAuthNeeded={renderAuthNeeded}
                              resolveProviderLogo={props.connectionLogos.forDomain}
                              loadRetainedScreenshot={loadRetainedScreenshot}
                              loadRetainedArtifact={loadRetainedArtifact}
                              loadVideoArtifactPlayback={loadVideoArtifactPlayback}
                              hasOlder={props.hasOlder}
                              loadingOlder={props.loadingOlder}
                              onLoadOlder={props.onLoadOlder}
                              hasNewer={props.hasNewer}
                              loadingNewer={props.loadingNewer}
                              onLoadNewer={props.onLoadNewer}
                              loadingOldest={props.loadingOldest}
                              onJumpToStart={async () => {
                                await props.onJumpToStart();
                              }}
                              onJumpToLatest={props.onJumpToLatest}
                              emptyState={
                                // Clear view hides history, not the retained failure or retry operation.
                                failureRecovery ??
                                (props.queue.stoppingPreviousAttempt ? (
                                  <EmptyState
                                    className="min-h-[24rem]"
                                    icon={
                                      <Loader2Icon className="size-4 animate-og-tw-spin motion-reduce:animate-none" />
                                    }
                                    title={
                                      props.queue.effectiveControl?.state === "paused"
                                        ? "Stopping current work"
                                        : "Stopping previous work"
                                    }
                                    description={
                                      props.queue.effectiveControl?.state === "paused"
                                        ? "Waiting for the current command to stop safely. Queued work stays saved."
                                        : "Your direction is saved. It starts after the previous command stops safely."
                                    }
                                  />
                                ) : props.initialLoading ? (
                                  <div className="flex min-h-[24rem]">
                                    <LoadingPanel />
                                  </div>
                                ) : props.historyReloadFailed ? (
                                  <ProblemPanel
                                    title="Conversation couldn't be loaded"
                                    description="Your saved messages are unchanged. Try loading them again."
                                    action={
                                      <Button
                                        variant="outline"
                                        onClick={() => void props.onJumpToLatest()}
                                      >
                                        Retry conversation
                                      </Button>
                                    }
                                  />
                                ) : (
                                  <EmptyState
                                    className="min-h-[24rem]"
                                    icon={
                                      props.session.status === "running" ||
                                      props.session.status === "recovering" ? (
                                        <Loader2Icon className="size-4 animate-og-tw-spin motion-reduce:animate-none" />
                                      ) : (
                                        <MessagesSquareIcon className="size-4" />
                                      )
                                    }
                                    title={timelineEmptyStateCopy.title}
                                    description={timelineEmptyStateCopy.description}
                                  />
                                ))
                              }
                            />
                          </TimelineStoppingProvider>
                        </InteractiveAnswerProvider>
                      </ToolReviewHistoryProvider>
                    </KnowledgeActivityProvider>
                  </LearningRefusalActionsProvider>
                </CardRequiredPresentationProvider>
              </div>
            </>
          }

          {forkEventId ? (
            <LazyPart fallback={null}>
              <MessageForkDialog
                key={forkEventId}
                session={props.session}
                events={props.events}
                sourceEventId={forkEventId}
                onForkClose={() => setForkEventId(null)}
              />
            </LazyPart>
          ) : null}

          {repositories.removalDialog}

          {phoneTouch ? null : modelRecoveryNotice}
          {phoneTouch ? null : answerNotUsedNotice}

          {/* One slim status row above the composer: the agent's wait, queue,
          goal and activity. Hides entirely when there are no signals. */}
          <div
            ref={statusRowRef}
            className={cn("mb-1 w-full shrink-0 has-[>div:empty]:hidden", gutter)}
          >
            {/* Positioned: on a phone the floating chips sit just above this row. */}
            <div className={cn("mx-auto w-full max-w-3xl", phoneTouch && "relative")}>
              {/* On a phone the retry notice joins the row, so the chips float above it. */}
              {phoneTouch ? modelRecoveryNotice : null}
              {phoneTouch ? answerNotUsedNotice : null}
              {/* Here, not in the conversation: it continues (and offers
              Continue) even while the conversation shows nothing. */}
              {cardContinue}
              <SessionAdmissionNotice
                key={`${props.session.workspaceId}:${props.session.id}`}
                session={props.session}
                machineAccess={machineAccess}
                sharedChat={sharedChat}
                machineAction={
                  <SessionMachinePickerAction
                    queuedWork
                    runsOn={runsOn}
                    workspaceId={props.session.workspaceId}
                    rigId={props.session.rigId}
                    move={moveRunsOn}
                  />
                }
                machines={runsOn.fleet.machines}
                onMoveToMachine={runsOn.fleet.canAttach ? moveSavedMessage : undefined}
                canControl={workspacePermissions.includes("sessions:control")}
                paused={admissionControl.state === "paused"}
                refreshRequired={admissionRefreshRequired}
                busy={
                  composer.resuming || composer.pausing || composer.sending || props.queue.mutating
                }
                onRecheck={() =>
                  recheckSessionAdmission({
                    control: admissionControl,
                    refreshOnly: admissionRefreshRequired,
                    resume: (control) =>
                      context.client.resumeSession(props.session.workspaceId, props.session.id, {
                        clientEventId: crypto.randomUUID(),
                        expectedControlEtag: control.controlEtag,
                      }),
                    refresh: [props.onReloadSession, props.queue.refresh],
                  })
                }
                onRefresh={async () => {
                  await Promise.all([props.onReloadSession(), props.queue.refresh()]);
                }}
                onAllowMachine={
                  machineAccess?.isOwner &&
                  runsOn.activeMachine?.enrollmentId &&
                  runsOn.activeMachine.sandboxId === props.session.activeSandboxId
                    ? async () => {
                        const enrollmentId = runsOn.activeMachine?.enrollmentId;
                        const allowed = enrollmentId
                          ? await allowMachineForChat({
                              client: context.client,
                              workspaceId: props.session.workspaceId,
                              session: props.session,
                              enrollmentId,
                            })
                          : false;
                        await Promise.allSettled([
                          props.onReloadSession(),
                          props.queue.refresh(),
                          runsOn.fleet.refresh(),
                        ]);
                        if (!allowed) throw new Error("machine could not be allowed");
                      }
                    : undefined
                }
                onContinueWaitingWork={async () => {
                  await context.client.continueSessionWaitingWork(
                    props.session.workspaceId,
                    props.session.id,
                  );
                  // A chat the refusal blocked resumes with the usual fenced
                  // Resume; a running chat picks them up at its next step.
                  if (
                    sessionAdmissionReason(props.session) !== null &&
                    admissionControl.state !== "paused"
                  )
                    await recheckSessionAdmission({
                      control: admissionControl,
                      refreshOnly: admissionRefreshRequired,
                      resume: (control) =>
                        context.client.resumeSession(props.session.workspaceId, props.session.id, {
                          clientEventId: crypto.randomUUID(),
                          expectedControlEtag: control.controlEtag,
                        }),
                      refresh: [props.onReloadSession, props.queue.refresh],
                    });
                  else await props.onReloadSession();
                  // Machines last: the notice clears once nothing waits, and a
                  // still-blocked session read in between would flash the refusal.
                  await runsOn.fleet.refresh();
                }}
              />
              <SessionInterventionNotice
                className="mb-2"
                interventions={ownInterventions}
                mutating={sessionInterventions.mutating}
                onResolve={(intervention, outcome) => {
                  void sessionInterventions
                    .resolve(intervention, outcome)
                    .then(() => props.onReloadSession());
                }}
              />
              {waitingSubSessions.length > 0 ? (
                <LazyPart fallback={null}>
                  {/* Links in sub-session questions resolve like links in the timeline. */}
                  <OpenGeniLinkProvider
                    resolveLink={resolveLink}
                    artifactScope={{
                      client: context.client,
                      workspaceId: props.session.workspaceId,
                      sessionId: props.session.id,
                    }}
                  >
                    <DescendantRequests
                      client={context.client}
                      workspaceId={props.session.workspaceId}
                      parentSessionId={props.session.id}
                      events={props.events}
                      waiting={waitingSubSessions}
                      onResolved={props.onDescendantResolved}
                      interventions={sessionInterventions}
                      onResumingChange={onSubSessionResumingChange}
                      refreshSignal={props.descendantRefreshSignal}
                      onAllowAccess={props.onAllowAccess}
                      onAnswerNotUsed={showAnswerNotUsed}
                      loadSkillReview={loadSkillReview}
                      allowedSaveTo={secretSaveTargets(
                        context.accessContext,
                        props.session.workspaceId,
                      )}
                    />
                  </OpenGeniLinkProvider>
                </LazyPart>
              ) : null}
              <ChatCards
                sessionId={props.session.id}
                open={chatCards.open}
                onClose={chatCards.onClose}
                composer={composerRegionRef}
              />
              <SessionChrome
                sessionStatus={props.session.status}
                waitingCards={chatCards.waiting}
                // Unless it is one of the person's cards: another's is not.
                needsYou={chatCards.covers ? null : needsYou}
                // Same rule as the header's Waiting badge, plus the merged admission control.
                wait={admissionControl.state === "active" ? sessionInputWait(props.session) : null}
                onOpenSession={props.onOpenSession}
                queue={props.queue}
                composer={terminal ? undefined : composer}
                queuedRecall={queuedRecall}
                goal={props.goal}
                readOnly={terminal}
                commandsCount={props.session.backgroundCommandActivity?.count ?? 0}
                commandsPanel={
                  <LazyPart fallback={<LoadingPanel label="Loading commands…" />}>
                    <SessionCommands
                      key={props.session.id}
                      sessionId={props.session.id}
                      readOnly={terminal}
                    />
                  </LazyPart>
                }
                agentsSignal={agentsSignal}
                floatingSignals={phoneTouch && !shortOfRoom}
                agentsPanel={
                  props.agentNodes.length > 0 ? (
                    <LazyPart fallback={<LoadingPanel label="Loading agents…" />}>
                      <SubagentTree
                        workspaceId={props.session.workspaceId}
                        nodes={props.agentNodes}
                      />
                    </LazyPart>
                  ) : null
                }
              />
            </div>
          </div>

          {/* A read-only chat can't continue: its notice offers a new chat instead. */}
          <div
            ref={composerRegionRef}
            data-read-only-composer={readOnlyArchive ? "hidden" : undefined}
            className={cn(
              "shrink-0",
              narrowPanel ? "pb-3" : "pb-4",
              gutter,
              readOnlyArchive && "hidden",
            )}
          >
            <div className="mx-auto w-full max-w-3xl">
              <PersonalResourceAttachmentSurface
                controller={personalAttachment}
                disabled={composerLocked || composer.sending}
                compact
              />
              <ConsoleComposer
                workspaceId={props.session.workspaceId}
                sessionId={props.session.id}
                usageRefreshKey={props.session.status}
                composer={composerDelivery}
                attachments={composerAttachments}
                effectiveControl={composer.effectiveControl}
                queuedAheadCount={props.queue.queue.length}
                queuedRecall={queuedRecall}
                running={
                  usageLimitTreeActive ||
                  sessionTurnKeepsRunControl(props.session.status) ||
                  props.pendingWake
                }
                canControlWorkspace={workspacePermissions.includes("workspace:admin")}
                controlLinks={{
                  workspaceHref: `/workspaces/${props.session.workspaceId}`,
                  sessionHref: (sessionId) =>
                    `/workspaces/${props.session.workspaceId}/sessions/${sessionId}`,
                }}
                disabled={composerLocked}
                header={
                  ownLoginsHeadsUp ||
                  unavailableModelNotice ||
                  pinnedAccountWaitNotice ||
                  ownAccountWaitNotice ||
                  codexUsageNotice ||
                  modelSwitchHeadsUp ||
                  usageLimitNotice ||
                  creditRefusalNotice ||
                  sendBlockerNotice ||
                  adminAccess?.state.ended ||
                  showMachineAccess ? (
                    <>
                      {!sessionAdmissionNeedsDifferentMachine(
                        sessionAdmissionReason(props.session),
                        machineAccess,
                      ) ? (
                        <SessionMachineAccessNotice
                          access={machineAccess}
                          shared={sharedChat}
                          className="px-3.5 pt-2.5 md:px-4"
                          action={
                            <SessionMachinePickerAction
                              runsOn={runsOn}
                              workspaceId={props.session.workspaceId}
                              rigId={props.session.rigId}
                              move={moveRunsOn}
                              compact={machineAccess?.isOwner === true}
                            />
                          }
                        />
                      ) : null}
                      {adminAccess ? <SessionAccessEndedNotice control={adminAccess} /> : null}
                      {unavailableModelNotice}
                      {pinnedAccountWaitNotice}
                      {codexUsageNotice}
                      {ownAccountWaitNotice}
                      {modelSwitchHeadsUp}
                      {usageLimitNotice}
                      {creditRefusalNotice ? (
                        <div className="px-2 pt-2">{creditRefusalNotice}</div>
                      ) : null}
                      {ownLoginsHeadsUp}
                      {sendBlockerNotice}
                    </>
                  ) : null
                }
                commandContext={commandContext}
                onClearView={props.onClearView}
                fileUploadsEnabled={context.clientConfig.fileUploads.enabled === true}
                transcriptionSuppressed={voiceActive}
                callActive={callLive}
                controlsLeading={
                  <>
                    <ComposerMobilePlus
                      onManageConnectors={() =>
                        void chatPaneNavigate({
                          to: "/workspaces/$workspaceId/plugins",
                          params: { workspaceId: props.session.workspaceId },
                        })
                      }
                      connectorActions={{
                        accountControls: {
                          groups: connectionAccounts.availableAccountGroups,
                          choices: connectionAccounts.accountChoices,
                          onChoose: connectionAccounts.selectAccount,
                          loading: connectionAccounts.loading,
                          error: connectionAccounts.error,
                          accessDenied: connectionAccounts.accessDenied,
                          onRefresh: () => void connectionAccounts.refresh(),
                          disabled:
                            composerLocked ||
                            composer.sending ||
                            durableToolsSaving ||
                            !durableToolsHydrated,
                        },
                      }}
                      chatSettings={
                        props.onOpenAgentSettings
                          ? {
                              workspaceId: props.session.workspaceId,
                              sessionId: props.session.id,
                              scope: chatLearningScope(props.session),
                              canEdit: workspacePermissions.includes("sessions:control"),
                              onOpen: props.onOpenAgentSettings,
                            }
                          : undefined
                      }
                      workspaceId={props.session.workspaceId}
                      disabled={composerLocked || composer.sending}
                      fileUploadsEnabled={context.clientConfig.fileUploads.enabled === true}
                      servers={selectableSessionMcpServers}
                      firstPartyTools={firstPartyToolOptions}
                      selection={durableToolSelection}
                      toolsSaving={durableToolsSaving}
                      toolsDisabled={
                        composer.sending ||
                        composerLocked ||
                        durableToolsSaving ||
                        !durableToolsHydrated
                      }
                      connectorCustomizing={connectorCustomizing}
                      onConnectorCustomizingChange={(next) => {
                        setConnectorCustomizingOverride(next);
                        if (next) return;
                        connectionAccounts.resetEmptyChoices();
                        void applyDurableToolPolicy(
                          followWorkspaceConnectorPolicy(durableToolsSnapshot),
                        );
                      }}
                      onToolSelectionChange={(next) => void saveDurableToolPolicy(next)}
                      {...(secretsView?.capabilityEnabled
                        ? {
                            secrets: {
                              summary: sessionSecretsSummary(
                                secretsView.policy,
                                secretsView.reachableVaults,
                              ),
                              panel: (
                                <SessionSecretsMenuBody
                                  vaults={secretsView.reachableVaults}
                                  policy={secretsView.policy}
                                  narrowedByParent={secretsView.narrowedBySessionId !== null}
                                  taskItems={secretsView.taskItems}
                                  canEdit={workspacePermissions.includes("sessions:control")}
                                  disabled={terminal}
                                  loading={sessionSecrets.loading}
                                  error={sessionSecrets.error}
                                  onRetry={() => sessionSecrets.refresh()}
                                  onPolicyChange={async (policy) => {
                                    await sessionSecrets.api.setSessionVaultPolicy(
                                      props.session.id,
                                      policy,
                                    );
                                    await sessionSecrets.refresh();
                                  }}
                                  onSaveTo={async (item, target) => {
                                    await sessionSecrets.api.moveItem(item.vaultId, item.id, {
                                      targetVaultId: target.id,
                                      mode: "copy",
                                    });
                                    toast.success(`Saved ${item.name} to ${target.name}`);
                                  }}
                                  onManage={() =>
                                    void navigate({
                                      to: "/workspaces/$workspaceId/secrets",
                                      params: { workspaceId: props.session.workspaceId },
                                    })
                                  }
                                />
                              ),
                            },
                          }
                        : {})}
                      repositories={{
                        selectedCount: repositories.selectionCount,
                        disabled: composerLocked || composer.sending,
                        panel: <FollowUpRepositoryMenuBody {...repositoryPickerProps} />,
                      }}
                      {...(runsOn.hasChoices ||
                      props.session.rigId ||
                      (runsOn.activeMachine && !runsOn.activeMachine.isSessionGroup)
                        ? {
                            runsOn: {
                              summary: runsOn.activeName,
                              panel: (
                                <SessionRunsOnMenuBody
                                  runsOn={runsOn}
                                  workspaceId={props.session.workspaceId}
                                  rigId={props.session.rigId ?? null}
                                  move={moveRunsOn}
                                />
                              ),
                            },
                          }
                        : {})}
                    />
                  </>
                }
                actionsEnd={
                  !composerLocked ? (
                    <LazyPart onLoadFailure="hide" fallback={null}>
                      <LazyCodexRealtimeControl
                        client={realtimeClient}
                        workspaceId={props.session.workspaceId}
                        sessionId={props.session.id}
                        sessionStatus={props.session.status}
                        effectiveControl={
                          props.queue.effectiveControl ?? props.session.effectiveControl
                        }
                        events={props.events}
                        eventsReady={!props.initialLoading}
                        codexConnected={codexConnected}
                        realtimeAutostartModel={props.realtimeAutostartModel}
                        onRealtimeAutostartConsumed={props.onRealtimeAutostartConsumed}
                        onVoiceActiveChange={onVoiceActiveChange}
                        onCallLiveChange={onCallLiveChange}
                        // Opengeni's own app records calls for the chat's agent.
                        callRecording
                        modelMenu="context"
                        primary="when-empty"
                      />
                    </LazyPart>
                  ) : null
                }
                // Voice sits beside Send (so a live voice session keeps its
                // control); with nothing to send, Send hides and voice is the
                // one filled button, as on Home.
                idleAction={composerLocked ? undefined : null}
                placeholder={chatComposerPlaceholder({
                  archived: readOnlyArchive !== null,
                  cancelled,
                  creditStopped:
                    Boolean(props.creditExhausted) &&
                    (props.session.status === "failed" || props.session.status === "idle"),
                  stopRefusal,
                  creditGap,
                  canBuyCredits,
                  showPurchasePrompts,
                })}
                controls={
                  <div className="@container/model-controls flex min-w-0 flex-1 items-center gap-1.5">
                    {/* The simplified interface has one model policy: a chat keeps the one it started with. */}
                    {simplifiedInterface ? null : (
                      <ModelPicker
                        composer
                        hasImageAttachments={attachments.attachments.some(
                          (file) =>
                            file.status !== "failed" && file.contentType.startsWith("image/"),
                        )}
                        open={modelPickerSession === props.session.id && !pendingRetryInput}
                        onOpenChange={(open) => {
                          setModelPickerSession(open ? props.session.id : null);
                          if (open) void modelCatalog.refresh();
                        }}
                        rows={modelCatalog.rows}
                        model={model}
                        keepVisible={[props.session.model]}
                        effort={reasoningEffort}
                        latencyMode={latencyMode}
                        disabled={modelPickerDisabled}
                        loading={modelCatalog.loading || composer.draftLoading}
                        error={modelCatalog.error ?? composerPolicyError}
                        sessionKey={props.session.id}
                        menuSide="top"
                        connectModelsHref={`/workspaces/${encodeURIComponent(props.session.workspaceId)}/settings?section=models`}
                        claudeSubscriptionAvailable={
                          context.clientConfig.claudeSubscriptionEnabled === true
                        }
                        antigravitySubscriptionAvailable={
                          context.clientConfig.antigravitySubscriptionEnabled === true &&
                          canConnectAntigravity(context.accessContext, props.session.workspaceId)
                        }
                        cursorSubscriptionAvailable={
                          context.clientConfig.cursorSubscriptionEnabled === true &&
                          canConnectCursor(context.accessContext, props.session.workspaceId)
                        }
                        onModelChange={(modelId) => {
                          composer.setModel(modelId);
                          usageModelSwitch.modelPicked(modelId);
                        }}
                        onEffortChange={composer.setReasoningEffort}
                        onLatencyModeChange={composer.setLatencyMode}
                      />
                    )}
                    {durableToolsError ? (
                      <span className="sr-only" role="alert">
                        {durableToolsError}
                      </span>
                    ) : null}
                  </div>
                }
              />
            </div>
          </div>
        </ChatViewportFileDropTarget>,
      ),
    ),
  );
}
