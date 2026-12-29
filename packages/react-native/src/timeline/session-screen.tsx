import { NativeTimelineMessagesProvider, type NativeTimelineMessages } from "./messages";
import type { ChatClient } from "@opengeni/sdk";
import {
  approvalsDecidable,
  conversationTimeline,
  personalMachineCopy,
  sessionAdmissionApprovedElsewhereCopy,
  sessionAdmissionCopy,
  sessionAdmissionMachineAccessCopy,
  timelineLivePause,
  ConversationSendProvider,
  useSessionStart,
  useSessionStartupTimeline,
  type ComposerStopConfirmation,
  type PendingPrompt,
  type AgentMessageItem,
  type AuthNeededItem,
  type StoredFileSource,
  type UserMessageItem,
} from "@opengeni/react/session";
import { formatClock } from "@opengeni/react/recordings";
import { machineDisplayName } from "@opengeni/react/sandbox-label-model";
import { accessNeededWording, useUnsentToolReviews } from "@opengeni/react/approval-review-model";
import { resolveAgentSignals, type AgentSignals } from "@opengeni/react/session-agents-model";
import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type ComponentRef,
  type ReactNode,
} from "react";
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  Text,
  View,
  type TextInput,
} from "react-native";
import { annotationHasNote, secretAnswerRefusalText } from "@opengeni/react/timeline-model";
import {
  defaultChatComposerMessages,
  type ChatComposerMessages,
} from "@opengeni/react/composer-messages";
import { Icon } from "./icon";
import { withAlpha } from "./primitives";
import { useAnswerNotUsedAlert } from "../answer-not-used-alert";
import type { OpenGeniNativeSessionController } from "../use-native-session";
import type { NativeFileAttachmentsResult } from "../attachments";
import {
  StoredFileImage,
  useNativeComposerAttachments,
  type NativeComposerAttachment,
} from "../stored-file-image";
import { composerRestingBottom, SessionComposer, type SessionComposerProps } from "./composer";
import { useLiquidGlass } from "./scroll-edge";
import { KeyboardLiftColumn, useNativeKeyboardFrame } from "./keyboard-frame";
import { TurnFeedbackButtons, useTurnRatings, type TurnFeedbackTarget } from "./feedback";
import { Button } from "./controls";
import { allowMoreAccess } from "./allow-more-access";
import { ApprovalStrip } from "./decisions";
import { HumanInputCard, type HumanInputCardProps } from "./decisions/question-card";
import { useApprovalStripCollapse } from "./decisions/strip-parts";
import { type ApprovalStripProps } from "./decisions/messages";
import { NativeMessageAttachments } from "./message-attachments";
import { QueueDock } from "./queue-dock";
import {
  AnnotationsChip,
  AnnotationsSheet,
  type AnnotationReveal,
  type NativeAnnotationLike,
} from "./annotations";
import { SessionCommandsList, SessionSignals, type SessionWaitingCards } from "./session-signals";
import type {
  ClientModel,
  OpenGeniClient,
  ResourceRef,
  ChatSession as Session,
  SessionBackgroundCommand,
} from "@opengeni/sdk";
import { createToolPicturesRenderer } from "./tool-pictures";
import { MessageTimeline } from "./message-timeline";
import { type NativeMessageTimelineProps } from "./message-timeline/types";
import { useNativeInChatConnect, type NativeInChatConnectOptions } from "./in-chat-connect";
import {
  personalMachineUseIntent,
  type MachineMoveChat,
} from "@opengeni/react/machine-request-model";
import { fontStyle, useNativeTimelineTheme } from "./theme";
import { useNativeTimelineMessages } from "./messages";
import { SingleSendWording, useOpenGeniText } from "@opengeni/react/messages";
import {
  InteractiveAnswerProvider,
  type InteractiveAnswerStore,
} from "@opengeni/react/interactive-answer-model";
import {
  platformTouchGap,
  platformTouchTarget,
  touchTargetSlop,
  TEXT_CONTROL_SLOP,
} from "./touch-target";

/** One empty list, so the strip can say what happened with nothing waiting. */
const NO_APPROVALS: ApprovalStripProps["approvals"] = [];

/* ----------------------------------------------------------------------------
   The web session page body at phone width: timeline (with the question card
   as its trailing state), the live approval strip and the composer, driven by
   the shared session controller. Navigation chrome belongs to the host.
   -------------------------------------------------------------------------- */

export interface NativeSessionScreenProps extends Omit<
  NativeMessageTimelineProps,
  // The screen owns its floating chips and scroll-edge fade.
  "items" | "events" | "status" | "trailing" | "floatingLeading" | "overlayScrollEdge"
> {
  controller: OpenGeniNativeSessionController<ChatClient>;
  /** The submitted first message, until its durable history is available. */
  pendingPrompt?: PendingPrompt | null | undefined;
  /** Composer slots (products add their own actions/options here). */
  composer?:
    | Partial<
        Pick<
          SessionComposerProps,
          | "renderLeading"
          | "options"
          | "optionsPending"
          | "header"
          | "placeholder"
          | "onAttach"
          | "messages"
          | "onActionFeedback"
          | "voice"
          | "call"
        >
      >
    | undefined;
  /** Extra content after the question card (host recovery, banners). */
  trailing?: ReactNode;
  /** Fixed host chrome above the timeline, inside the keyboard-avoiding area. */
  topBar?: ReactNode;
  bottomInset?: number | undefined;
  /** Distance from this screen's bottom edge to the window bottom (e.g. a tab bar). */
  keyboardBottomOffset?: number | undefined;
  /** Reply feedback (thumbs beside Copy), as the web timeline offers it. */
  feedback?: TurnFeedbackTarget | undefined;
  /** Translations for the question card (the shared human-input catalog). */
  humanInputMessages?: HumanInputCardProps["messages"];
  /** Translations for the approval strip. */
  approvalMessages?: ApprovalStripProps["messages"];
  /**
   * The review each pending approval shows, as the web `ApprovalSurface`'s
   * `loadReview`: the server's (`client.getToolActionReview`) or the host's
   * own plain title and consequence instead of the tool's raw arguments.
   * With `client`, an approval this resolves `null` for shows the server's
   * saved review. See `ApprovalStrip`'s `loadReview`.
   */
  loadReview?: ApprovalStripProps["loadReview"];
  /** Whether the card shows the call's arguments while waiting for a review. Defaults to true. */
  showArgumentsWhileLoading?: ApprovalStripProps["showArgumentsWhileLoading"];
  /**
   * Whether several waiting actions offer Approve all (Decline all always
   * shows). See `ApprovalStrip`'s `allowApproveAll`.
   */
  allowApproveAll?: ApprovalStripProps["allowApproveAll"];
  /** See `ApprovalStrip`'s `standingApproval`. */
  standingApproval?: ApprovalStripProps["standingApproval"];
  /**
   * Set `"here"` so an action whose account lacks access also says that it goes
   * ahead once the provider allows it. See `ApprovalStrip`'s `accessAllowedIn`.
   */
  accessAllowedIn?: ApprovalStripProps["accessAllowedIn"];
  /** Reads the commands panel (the full client; omit to hide command details). */
  client?: ChatClient<OpenGeniClient> | undefined;
  /**
   * Let people finish an agent's "connect your account" request in the chat,
   * with the web conversation's cards: sign-in opens the system sign-in
   * browser and comes back to the app, keys go into the secure field, and the
   * agent continues once setup is done. Needs `client`; omit to show the
   * request as a row.
   */
  inChatConnect?: NativeInChatConnectOptions | undefined;
  /** Model catalog for the agents panel rows. */
  models?: readonly ClientModel[] | undefined;
  /**
   * Show how the agent works behind the scenes: above the composer, the goal,
   * agents and commands chips; on each turn row, the live step and step
   * facets. Defaults to true. Set `false` for end users to whom a paused
   * goal, a count of helper agents, a running command or a tool step means
   * nothing: turn rows then read only "Working · 8s" / "Worked for 8s".
   * Or hide only some of them, for example `{ goal: false }` to drop the goal
   * chip and keep helper agents and turn-row detail (see the web
   * `AgentSignalOptions`). Queued messages, approvals and the agent's
   * questions always show.
   */
  agentSignals?: AgentSignals | undefined;
  /**
   * What waits for the person in this chat and the chats below it, for a host
   * that has decision cards: a chip leads the row above the composer. Nothing
   * shows without it, or while `count` is 0.
   */
  waitingCards?: SessionWaitingCards | null | undefined;
  /** Translations for the strings the native surfaces draw (merged over any provider above). */
  timelineMessages?: Partial<NativeTimelineMessages> | undefined;
  /**
   * Draw the composer yourself. Receives exactly the props the shared
   * `SessionComposer` would get (queue dock, approvals and attachment chips
   * included), so a host can restyle it or render its own native composer.
   * A floating composer must report its height through `onHeightChange`.
   * The floating chips sit 8pt above that height, so a composer with clear
   * room at its top shows them that much higher.
   * With Liquid Glass (iOS 26), the screen draws the scroll-edge fade above
   * the composer itself, under the floating chips and jump buttons, and
   * passes `scrollEdge: false`.
   */
  renderComposer?: ((props: SessionComposerProps) => ReactNode) | undefined;
  /**
   * Where interactive answers (`opengeni-ui`) remember picks, filters and
   * whether a pick was sent, for example AsyncStorage. Without it they are
   * remembered until the app closes.
   */
  answerStore?: InteractiveAnswerStore | undefined;
}

export function NativeSessionScreen({
  controller,
  composer: composerSlots,
  trailing,
  topBar,
  bottomInset,
  keyboardBottomOffset,
  feedback,
  humanInputMessages,
  approvalMessages,
  loadReview,
  showArgumentsWhileLoading,
  allowApproveAll,
  standingApproval,
  accessAllowedIn,
  client,
  inChatConnect,
  models,
  agentSignals,
  waitingCards,
  timelineMessages,
  renderComposer,
  renderMessageActions: hostMessageActions,
  answerStore,
  ...timelineProps
}: NativeSessionScreenProps) {
  const status = controller.sessionStatus;
  // One Send (`busySend: "steer"` without `offerQueue`): waiting messages,
  // not a queue, and no Steer to learn.
  return (
    <SingleSendWording enabled={controller.composer.singleSend === true}>
      <InteractiveAnswerProvider
        // A pick goes out as the person's next message, through the ordinary Send.
        send={controller.composer.send}
        scope={controller.sessionId}
        store={answerStore}
        // Like the web: a cancelled or archived chat can't take another message.
        readOnly={status === "cancelled" || controller.archived}
      >
        <ConversationSendProvider
          // Host components in the timeline send through the same Send.
          send={
            status === "cancelled" || controller.archived ? undefined : controller.composer.send
          }
        >
          <NativeTimelineMessagesProvider messages={timelineMessages}>
            <SessionScreenBoundary sessionId={controller.sessionId}>
              <SessionScreenBody
                controller={controller}
                composer={composerSlots}
                trailing={trailing}
                topBar={topBar}
                bottomInset={bottomInset}
                keyboardBottomOffset={keyboardBottomOffset}
                feedback={feedback}
                humanInputMessages={humanInputMessages}
                approvalMessages={approvalMessages}
                loadReview={loadReview}
                showArgumentsWhileLoading={showArgumentsWhileLoading}
                allowApproveAll={allowApproveAll}
                standingApproval={standingApproval}
                accessAllowedIn={accessAllowedIn}
                client={client}
                inChatConnect={inChatConnect}
                models={models}
                agentSignals={agentSignals}
                waitingCards={waitingCards}
                renderComposer={renderComposer}
                renderMessageActions={hostMessageActions}
                {...timelineProps}
              />
            </SessionScreenBoundary>
          </NativeTimelineMessagesProvider>
        </ConversationSendProvider>
      </InteractiveAnswerProvider>
    </SingleSendWording>
  );
}

/**
 * One chat must never take the app down. In a release build React Native
 * turns an uncaught render error into a fatal crash, so a failure while
 * drawing this conversation shows the load-failure state with Try again
 * instead, and the rest of the app keeps working.
 */
class SessionScreenBoundary extends Component<
  { sessionId: string; children: ReactNode },
  { error: Error | null; sessionId: string }
> {
  override state: { error: Error | null; sessionId: string } = {
    error: null,
    sessionId: this.props.sessionId,
  };

  static getDerivedStateFromError(error: unknown): { error: Error } {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  static getDerivedStateFromProps(
    props: { sessionId: string },
    state: { error: Error | null; sessionId: string },
  ): { error: Error | null; sessionId: string } | null {
    // Another chat starts clean.
    return props.sessionId === state.sessionId ? null : { error: null, sessionId: props.sessionId };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("Opengeni session screen failed to render", error, info.componentStack);
  }

  override render(): ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <LoadFailure
        message={this.state.error.message}
        onRetry={() => this.setState({ error: null })}
      />
    );
  }
}

function SessionScreenBody({
  controller,
  pendingPrompt,
  composer: composerSlots,
  trailing,
  topBar,
  bottomInset,
  keyboardBottomOffset,
  feedback,
  humanInputMessages,
  approvalMessages,
  loadReview,
  showArgumentsWhileLoading,
  allowApproveAll,
  standingApproval,
  accessAllowedIn,
  client,
  inChatConnect,
  models,
  agentSignals,
  waitingCards,
  renderComposer,
  renderMessageActions: hostMessageActions,
  ...timelineProps
}: Omit<NativeSessionScreenProps, "timelineMessages" | "answerStore">) {
  const theme = useNativeTimelineTheme();
  const t = useOpenGeniText();
  const m = useNativeTimelineMessages();
  const signals = resolveAgentSignals(agentSignals);
  const { composer, queue, humanInput, approvals, control, attachments } = controller;
  // A pinned approval arrives unfolded and folds once the reader scrolls the
  // conversation, so the history it covers can be read; its bar stays until
  // it is answered.
  const [approvalsFolded, setApprovalsFolded] = useApprovalStripCollapse(approvals);
  // With the full client, each approval card reads the server's saved review
  // of its action after any review of the host's own: a large Code Mode
  // request carries no inline arguments, so without it the card can't say
  // what it does.
  const reviewWorkspaceId = controller.workspaceId;
  const reviewSessionId = controller.sessionId;
  const approvalReviews = useMemo<ApprovalStripProps["loadReview"]>(() => {
    if (!client) return loadReview;
    const saved = (approval: { id: string }) =>
      client.getToolActionReview(reviewWorkspaceId, reviewSessionId, approval.id);
    return loadReview
      ? async (approval) => (await loadReview(approval)) ?? (await saved(approval))
      : saved;
  }, [loadReview, client, reviewWorkspaceId, reviewSessionId]);
  // With the full client, a "Save this Skill?" question shows what it saves.
  const skillReviews = useMemo<HumanInputCardProps["loadSkillReview"]>(
    () =>
      client
        ? (reference) =>
            client.readWorkspaceSkill(reviewWorkspaceId, reference.skillId, reference.revisionId)
        : undefined,
    [client, reviewWorkspaceId],
  );
  const composerInput = useRef<ComponentRef<typeof TextInput>>(null);
  const annotationReveal = useRef<AnnotationReveal | null>(null);
  const draftAnnotations = composer.annotations ?? [];
  const annotationsIncomplete = draftAnnotations.some(
    (annotation) => annotation.note.trim().length === 0,
  );
  const reviewTargetId = composer.annotationReviewTargetId ?? null;
  const [reviewOpen, setReviewOpen] = useState(false);
  // A new quote, a marker tap or a send with an empty note opens its note.
  useEffect(() => {
    if (reviewTargetId) setReviewOpen(true);
  }, [reviewTargetId]);
  const closeReview = useCallback(() => {
    setReviewOpen(false);
    composer.clearAnnotationReviewTarget?.();
  }, [composer]);
  const [queuedReview, setQueuedReview] = useState<readonly NativeAnnotationLike[] | null>(null);
  const renderToolPictures = useMemo(
    () =>
      client
        ? createToolPicturesRenderer({
            client,
            workspaceId: controller.workspaceId,
            sessionId: controller.sessionId,
          })
        : undefined,
    [client, controller.workspaceId, controller.sessionId],
  );
  // Alert the timeline to a send; its followOwnSend prop controls the jump.
  const [followLatestSignal, setFollowLatestSignal] = useState(0);
  const followLatest = useCallback(() => setFollowLatestSignal((value) => value + 1), []);
  // The composer floats over the conversation; its occupied height insets the timeline.
  const [composerHeight, setComposerHeight] = useState(120);
  // A glass composer lets the conversation scroll beneath it, under a
  // scroll-edge fade. The timeline draws that fade, under its floating chips
  // and jump buttons, so it never dims them.
  const glass = useLiquidGlass();
  // iOS lifts the whole room with the host's live keyboard frame; Android
  // keeps the composer's own lift, measured against the resized window.
  const keyboardFrame = useNativeKeyboardFrame();
  const liftFrame = Platform.OS === "android" ? null : keyboardFrame;
  const conversation = useMemo(
    () => conversationTimeline(controller.timeline, queue, composer),
    [controller.timeline, queue, composer],
  );
  const items = useSessionStartupTimeline(conversation, {
    session: controller.session.session,
    events: controller.events,
    optimisticMessages: composer.optimisticMessages,
    hasNewer: false,
    queue: queue.snapshot,
    pendingPrompt,
    historyReady: controller.initialHistoryReady ?? !controller.initialLoading,
  });
  // What a composer Send would carry now, for a card that moves the chat onto
  // a machine: read when the person chooses, never captured earlier.
  const sendState = useRef({ controller, queue, humanInput, t });
  sendState.current = { controller, queue, humanInput, t };
  const machineChat = useCallback((): MachineMoveChat => {
    const {
      controller: current,
      queue: currentQueue,
      humanInput: input,
      t: text,
    } = sendState.current;
    const session = current.session.session;
    const archived = Boolean(session?.archived || session?.retention?.archive);
    const effective = currentQueue.effectiveControl ?? session?.effectiveControl;
    return {
      blocked: archived
        ? text("native.timeline.machineRequest.blockedArchived")
        : current.sessionStatus === "cancelled"
          ? text("native.timeline.machineRequest.blockedEnded")
          : null,
      awaitingHuman: input.requests.length > 0 && current.sessionStatus === "requires_action",
      // Moving the chat onto the person's own machine turns it on in this workspace.
      personalMachineIntent: personalMachineUseIntent(session?.tenancy, "always"),
      extras: effective?.controlEtag ? { controlEtag: effective.controlEtag } : {},
    };
  }, []);
  const chatMoved = useCallback(async () => {
    const { controller: current, queue: currentQueue } = sendState.current;
    await Promise.all([current.session.refresh(), currentQueue.refresh()]).catch(() => undefined);
  }, []);
  const stockAuthNeeded = useNativeInChatConnect({
    client,
    workspaceId: controller.workspaceId,
    sessionId: controller.sessionId,
    items,
    options: inChatConnect,
    chat: machineChat,
    onChatMoved: chatMoved,
  });
  // Approving an action whose account lacks access asks its provider first, in
  // the sign-in browser; without one, the card only says the access is missing.
  const allowsAccess = Boolean(client && inChatConnect);
  const allowAccess = useCallback<NonNullable<ApprovalStripProps["onAllowAccess"]>>(
    async (access, _approval, signal) => {
      await allowMoreAccess({
        t,
        client: client!,
        workspaceId: reviewWorkspaceId,
        connectionId: access.connectionId,
        scopes: access.scopes,
        consent: accessNeededWording(t, access).consent,
        options: inChatConnect!,
        signal,
      });
      return true;
    },
    [client, inChatConnect, reviewWorkspaceId, t],
  );
  const hostAuthNeeded = timelineProps.renderAuthNeeded;
  const renderAuthNeeded = useCallback(
    (item: AuthNeededItem) => hostAuthNeeded?.(item) ?? stockAuthNeeded?.(item),
    [hostAuthNeeded, stockAuthNeeded],
  );
  const status = controller.sessionStatus;
  const paused = queue.effectiveControl?.state === "paused";
  // Known without a layout, so the composer makes the card's room at once.
  const approvalsShown = approvals.length > 0 && approvalsDecidable(status);
  const unsentShown = useUnsentToolReviews({ scope: controller.sessionId }).length > 0;
  const waitingOnInput = humanInput.requests.length > 0 && status === "requires_action";
  useAnswerNotUsedAlert(humanInput);
  const busy =
    composer.sending || composer.pausing || composer.resuming || composer.stopping === true;
  // A Stop waiting for confirmation has nothing left to ask once the work
  // ends, and a call that goes live takes the row back from it.
  const cancelStopConfirmation = composer.cancelStopConfirmation;
  const stopConfirmationWaiting = composer.stopConfirmation != null;
  const callLive = composerSlots?.call?.live === true;
  useEffect(() => {
    if (stopConfirmationWaiting && (!controller.runActive || callLive)) cancelStopConfirmation?.();
  }, [stopConfirmationWaiting, controller.runActive, callLive, cancelStopConfirmation]);
  const { ratings, rate } = useTurnRatings(feedback);
  const failed = controller.connectionState === "error";
  useAutoRecover(
    failed && controller.active,
    controller.connectionState === "live",
    controller.refresh,
  );
  const empty = items.length === 0;
  // Goal, agents and commands float over the conversation's bottom edge,
  // beside its jump buttons, instead of taking a row above the composer.
  const sessionSignals =
    waitingCards || signals.goal || signals.agents || signals.commands ? (
      <SessionSignals
        waitingCards={waitingCards}
        goal={signals.goal ? controller.goal : null}
        agents={signals.agents ? (controller.lineage.lineage?.children ?? []) : []}
        commandsCount={
          signals.commands ? (controller.session.session?.backgroundCommandActivity?.count ?? 0) : 0
        }
        onOpenSession={timelineProps.onOpenSession}
        models={models}
        readOnly={status === "failed" || status === "cancelled" || controller.archived}
        renderCommands={() =>
          client ? (
            <NativeSessionCommands
              client={client}
              workspaceId={controller.workspaceId}
              sessionId={controller.sessionId}
            />
          ) : null
        }
      />
    ) : null;
  // Web order beside Copy: reply feedback, then host actions (fork, share…).
  const renderMessageActions = useCallback(
    (item: AgentMessageItem | UserMessageItem) => {
      const host = hostMessageActions?.(item);
      if (!feedback || item.kind !== "agent-message" || item.streaming || !item.turnId) return host;
      const turnId = item.turnId;
      return (
        <>
          <TurnFeedbackButtons
            target={feedback}
            turnId={turnId}
            saved={ratings[turnId]}
            onRated={(sentiment) => rate(turnId, sentiment)}
          />
          {host}
        </>
      );
    },
    [feedback, hostMessageActions, rate, ratings],
  );
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.bg }}>
      {topBar}
      {/* The conversation and its floating composer share the room under the
          host's top bar, which bounds how tall the composer's cards may grow.
          With a live keyboard frame from the host, the room itself ends at the
          keyboard, so both follow it frame by frame (an interactive dismissal
          included) without re-measuring the composer. */}
      <KeyboardLiftColumn
        frame={liftFrame}
        restingBottom={composerRestingBottom({ floating: true, ios: true, bottomInset })}
        keyboardBottomOffset={keyboardBottomOffset ?? 0}
        style={{ flex: 1 }}
      >
        <MessageTimeline
          onAnnotate={composer.addAnnotation}
          draftAnnotations={composer.annotations}
          onDraftAnnotationSelect={composer.requestAnnotationReview}
          annotationRevealRef={annotationReveal}
          followLatestSignal={followLatestSignal}
          renderToolPictures={renderToolPictures}
          {...timelineProps}
          onReaderScrollStart={() => {
            timelineProps.onReaderScrollStart?.();
            if (approvals.length > 0) setApprovalsFolded(true);
          }}
          agentSignals={agentSignals}
          hasOlder={controller.hasOlder}
          loadingOlder={controller.loadingOlder}
          onLoadOlder={controller.loadOlder}
          contentInsetBottom={composerHeight + 20}
          overlayInsetBottom={composerHeight}
          floatingLeading={sessionSignals}
          overlayScrollEdge={glass}
          renderMessageActions={feedback || hostMessageActions ? renderMessageActions : undefined}
          renderAuthNeeded={renderAuthNeeded}
          renderUserAttachments={
            timelineProps.renderUserAttachments ??
            (client
              ? (item) => (
                  <NativeMessageAttachments
                    client={client}
                    workspaceId={controller.workspaceId}
                    sessionId={controller.sessionId}
                    resources={item.resources}
                  />
                )
              : undefined)
          }
          items={items}
          events={controller.events}
          status={status}
          pause={timelineLivePause(
            queue.effectiveControl ?? controller.session.session?.effectiveControl,
          )}
          emptyState={
            empty && failed ? (
              <LoadFailure
                message={loadFailureMessage(controller.error, m.connectionFailed)}
                onRetry={() => void controller.refresh()}
              />
            ) : empty && controller.initialLoading ? (
              <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 8 }}>
                <ActivityIndicator color={theme.colors["fg-muted"]} />
              </View>
            ) : timelineProps.emptyState !== undefined ? (
              timelineProps.emptyState
            ) : (
              // Never blank: a chat with nothing said yet (one whose only call ended
              // before anyone spoke, say) reads as an empty conversation, as on the web.
              <EmptyConversation />
            )
          }
          trailing={
            <>
              {controller.admissionBlocked && !paused && controller.session.session ? (
                <StuckCard
                  session={controller.session.session}
                  client={controller.client}
                  workspaceId={controller.workspaceId}
                  busy={composer.resuming || control.controlling}
                  onSessionChanged={async () => {
                    await Promise.all([controller.session.refresh(), queue.refresh()]);
                  }}
                />
              ) : null}
              {waitingOnInput ? (
                <HumanInputCard
                  requests={humanInput.requests}
                  respondingRequestId={humanInput.respondingRequestId}
                  error={
                    secretAnswerRefusalText(humanInput.mutationError) ??
                    humanInput.mutationError?.message
                  }
                  messages={humanInputMessages}
                  renderMarkdown={timelineProps.renderMarkdown}
                  loadSkillReview={skillReviews}
                  onSubmit={async (requestId, response) => {
                    // A failed send resolves null. Reject so the card keeps what
                    // was typed (including a secret) for a retry.
                    if (!(await humanInput.respond(requestId, response)))
                      throw new Error(t("sessionConversation.yourAnswerWasnTSent"));
                  }}
                />
              ) : null}
              {trailing}
            </>
          }
        />
        {(renderComposer ?? renderSharedComposer)({
          floating: true,
          aboveVisible: approvalsShown || unsentShown,
          // The timeline draws the scroll-edge fade under its floating controls.
          scrollEdge: false,
          // The lifted room already clears the keyboard.
          ...(liftFrame ? { liftWithKeyboard: false } : {}),
          onHeightChange: (height) => setComposerHeight(Math.round(height)),
          onActionFeedback: composerSlots?.onActionFeedback,
          value: composer.value,
          onChangeText: composer.setValue,
          // A quote without its note cannot be sent: Send opens that note instead
          // of staying disabled with no reason given.
          onSend: () => {
            if (annotationsIncomplete) composer.requestAnnotationReview?.();
            else {
              followLatest();
              void composer.send();
            }
          },
          // The other choice beside Send while the agent works: Queue when
          // Send steers, Steer when Send queues.
          alternateSend: composer.alternateSend ?? null,
          ...(composer.sendAlternate
            ? {
                onAlternateSend: () => {
                  if (annotationsIncomplete) {
                    composer.requestAnnotationReview?.();
                    return;
                  }
                  followLatest();
                  void composer.sendAlternate?.();
                },
              }
            : {}),
          canSend: (composer.canSend || (annotationsIncomplete && !composer.sending)) && !busy,
          sending: composer.sending,
          running: controller.runActive,
          paused: paused,
          pauseBusy: composer.pausing || composer.resuming || composer.stopping === true,
          onPause: () => void composer.pause(),
          ...(composer.stop ? { onStop: () => void composer.stop?.() } : {}),
          onResume: () => void composer.resume(),
          onAttach: composerSlots?.onAttach ?? (() => void attachments.pickImages()),
          onPasteImages: (files) => void attachments.addFiles(files),
          renderLeading: composerSlots?.renderLeading,
          options: composerSlots?.options,
          optionsPending: composerSlots?.optionsPending,
          placeholder: composerSlots?.placeholder,
          bottomInset: bottomInset,
          keyboardBottomOffset: keyboardBottomOffset,
          inputRef: composerInput,
          messages: composerSlots?.messages,
          voice: composerSlots?.voice,
          call: composerSlots?.call,
          below: composer.stopConfirmation ? (
            <StopConfirmStrip
              confirmation={composer.stopConfirmation}
              messages={composerSlots?.messages}
              stopping={composer.stopping === true}
              onCancel={() => composer.cancelStopConfirmation?.()}
              onConfirm={() => void composer.confirmStop?.()}
            />
          ) : composer.draftConflict ? (
            <DraftConflictStrip
              messages={composerSlots?.messages}
              onResolve={(choice) => void composer.resolveDraftConflict(choice)}
            />
          ) : null,
          header: (
            <>
              {composerSlots?.header}
              <AttachmentChips
                attachments={attachments}
                restoredResources={composer.restoredResources}
                onRemoveRestoredResource={composer.removeRestoredResource}
                fileSource={composer.fileSource}
              />
              {draftAnnotations.length > 0 && composer.removeAnnotation ? (
                <View style={{ paddingHorizontal: 12, paddingTop: 10 }}>
                  <AnnotationsChip
                    annotations={draftAnnotations}
                    onPress={() => composer.requestAnnotationReview?.()}
                    onClear={() => {
                      const removeAll = () => {
                        for (const annotation of draftAnnotations) {
                          composer.removeAnnotation?.(annotation.id);
                        }
                      };
                      // Bare quotes go at once; written notes are worth one confirm,
                      // since the × sits right beside the chip.
                      if (!draftAnnotations.some((item) => annotationHasNote(item.note))) {
                        removeAll();
                        return;
                      }
                      Alert.alert(
                        t("native.timeline.annotations.removeAllTitle", {
                          count: draftAnnotations.length,
                        }),
                        t("native.timeline.annotations.removeAllMessage", {
                          count: draftAnnotations.filter((item) => annotationHasNote(item.note))
                            .length,
                        }),
                        [
                          { text: t("native.timeline.annotations.cancel"), style: "cancel" },
                          {
                            text: t("native.timeline.annotations.removeAllConfirm"),
                            style: "destructive",
                            onPress: removeAll,
                          },
                        ],
                      );
                    }}
                  />
                </View>
              ) : null}
            </>
          ),
          above: (
            <>
              <QueueDock
                queue={queue}
                composer={composer}
                singleSend={composer.singleSend === true}
                fileSource={composer.fileSource ?? attachments.fileSource}
                onComposerFocus={() => composerInput.current?.focus()}
                onReviewAnnotations={setQueuedReview}
              />
              {/* The pause's other approvals stay up while a decision resumes the turn. */}
              {approvalsShown || unsentShown ? (
                <ApprovalStrip
                  unsentEditsScope={controller.sessionId}
                  onCopy={timelineProps.onCopy}
                  approvals={approvalsShown ? approvals : NO_APPROVALS}
                  collapsed={approvalsFolded}
                  onCollapsedChange={setApprovalsFolded}
                  messages={approvalMessages}
                  loadReview={approvalReviews}
                  showArgumentsWhileLoading={showArgumentsWhileLoading}
                  allowApproveAll={allowApproveAll}
                  standingApproval={standingApproval}
                  onAllowAccess={allowsAccess ? allowAccess : undefined}
                  accessAllowedIn={accessAllowedIn}
                  onApproveEdited={async (id, edits) => {
                    const given = await control.approve(id, undefined, undefined, {
                      throwOnError: true,
                      edits,
                    });
                    return given === null ? false : undefined;
                  }}
                  onDecide={async (id, decision, answer) => {
                    // A refusal rejects, so its card says why and waits again.
                    const options = { throwOnError: true };
                    const given = await (decision === "approve"
                      ? control.approve(id, undefined, answer, options)
                      : control.reject(id, undefined, options));
                    return given === null ? false : undefined;
                  }}
                />
              ) : null}
            </>
          ),
        })}
      </KeyboardLiftColumn>
      <AnnotationsSheet
        open={reviewOpen}
        onClose={closeReview}
        annotations={draftAnnotations}
        editable={Boolean(composer.updateAnnotation)}
        focusId={reviewTargetId}
        onFocusConsumed={composer.clearAnnotationReviewTarget}
        onUpdate={composer.updateAnnotation}
        onRemove={composer.removeAnnotation}
        onReveal={(source, quote) => annotationReveal.current?.(source, quote) ?? false}
        onCommit={() => {
          closeReview();
          setTimeout(() => composerInput.current?.focus(), 250);
        }}
      />
      <AnnotationsSheet
        open={queuedReview !== null}
        onClose={() => setQueuedReview(null)}
        annotations={queuedReview ?? []}
        editable={false}
        onReveal={(source, quote) => annotationReveal.current?.(source, quote) ?? false}
      />
    </View>
  );
}

/**
 * A failed session stream retries with backoff (1s doubling to 30s) while the
 * screen is active, so a transient API outage recovers without a relaunch.
 */
function useAutoRecover(failed: boolean, live: boolean, refresh: () => Promise<void>) {
  const delay = useRef(1_000);
  useEffect(() => {
    // Only a live stream ends the outage; a retry briefly clears the error.
    if (live) delay.current = 1_000;
  }, [live]);
  useEffect(() => {
    if (!failed) return;
    const timer = setTimeout(() => {
      delay.current = Math.min(delay.current * 2, 30_000);
      void refresh();
    }, delay.current);
    return () => clearTimeout(timer);
  }, [failed, refresh]);
}

/** Transport failures read as a connection problem, never as a native stack. */
function loadFailureMessage(error: Error | null, connectionFailed: string): string | undefined {
  if (!error) return undefined;
  if (
    error.name === "TypeError" ||
    /fetch failed|network request failed|could not connect|offline|timed out/i.test(error.message)
  ) {
    return connectionFailed;
  }
  return error.message;
}

/** The built-in empty state; a host replaces it by passing its own `emptyState`. */
function EmptyConversation() {
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  return (
    <View
      accessible
      accessibilityRole="summary"
      style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 8, padding: 24 }}
    >
      <Icon scaleWithText name="messages-square" size={20} color={theme.colors["fg-muted"]} />
      <Text
        style={{
          ...fontStyle(theme, 500),
          fontSize: 15,
          color: theme.colors.fg,
          textAlign: "center",
        }}
      >
        {m.emptyTitle}
      </Text>
      <Text
        style={{
          ...fontStyle(theme),
          fontSize: 13,
          lineHeight: 18,
          color: theme.colors["fg-muted"],
          textAlign: "center",
        }}
      >
        {m.emptyBody}
      </Text>
    </View>
  );
}

function LoadFailure({ message, onRetry }: { message?: string | undefined; onRetry: () => void }) {
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 10, padding: 24 }}>
      <Icon scaleWithText name="circle-alert" size={20} color={theme.colors["status-failed"]} />
      <Text style={{ ...fontStyle(theme, 500), fontSize: 15, color: theme.colors.fg }}>
        {m.loadFailedTitle}
      </Text>
      {message ? (
        <Text
          style={{
            ...fontStyle(theme),
            fontSize: 13,
            lineHeight: 18,
            color: theme.colors["fg-muted"],
            textAlign: "center",
          }}
        >
          {message}
        </Text>
      ) : null}
      <Button label={m.retry} onPress={onRetry} />
    </View>
  );
}

/**
 * The runtime could not start this session's next step. It says what is
 * blocking it plainly; the kept work starts by itself once that is fixed. The
 * machine's owner can allow it here, and an unknown failure offers Try again.
 */
function StuckCard({
  session,
  client,
  workspaceId,
  busy,
  onSessionChanged,
}: {
  session: Session;
  client: OpenGeniNativeSessionController<ChatClient>["client"];
  workspaceId: string;
  busy: boolean;
  onSessionChanged: () => Promise<void>;
}) {
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  const t = useOpenGeniText();
  // The same state as the web notice: why the saved message didn't start, the
  // machines this person may move the chat to, and the one action that fixes it.
  const start = useSessionStart({ session, onSessionChanged, client, workspaceId });
  const [failed, setFailed] = useState(false);
  // The recheck is one fenced Resume outside the session control runner, so
  // the card holds its own pending state: busy while it runs, and a second tap
  // before the first settles sends nothing (as the web notice does).
  const [rechecking, setRechecking] = useState(false);
  const recheckPending = useRef(false);
  const [moving, setMoving] = useState<string | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const c = theme.colors;
  const reason = start.reason;
  const machine =
    start.needsDifferentMachine && start.machineAccess
      ? personalMachineCopy(t, start.machineAccess, { queued: true })
      : null;
  // The person's own saved message was approved for another of their
  // machines: name it and offer to run it there; a recheck can't help here.
  const approvedTarget = start.approvedMachines[0] ?? null;
  const approved =
    !machine && start.approvedElsewhere && start.machineAccess
      ? sessionAdmissionApprovedElsewhereCopy(t, start.machineAccess, approvedTarget)
      : null;
  const runOnApprovedMachine = start.runOnApprovedMachine;
  // The web notice's words for the known refusal; the native stuck copy when
  // the block is only known from its status event. Most refusals start by
  // themselves once fixed, so they offer no button; the machine's owner gets
  // Allow for this chat, and only an unknown failure gets Try again.
  const paused = session.effectiveControl.state === "paused";
  const copy = reason
    ? start.needsMachineAccess && start.machineAccess
      ? sessionAdmissionMachineAccessCopy(t, start.machineAccess, {
          canAllowHere: start.allowMachine !== undefined,
          paused,
          shared: start.sharedChat,
        })
      : sessionAdmissionCopy(t, reason)
    : null;
  const allowing = start.needsMachineAccess && start.machineAccess?.isOwner === true;
  const actionLabel = !copy
    ? paused
      ? null
      : m.stuckRetry
    : allowing
      ? start.allowMachine
        ? copy.action
        : null
      : copy.action && !paused
        ? copy.action
        : null;
  const runAction = allowing ? start.allowMachine : start.recheck;
  const tone =
    approved || (copy && (copy.action === null || allowing))
      ? c["status-waiting"]
      : c["status-failed"];
  const textStyle = { ...fontStyle(theme), fontSize: 14, lineHeight: 20, color: c["fg-muted"] };
  return (
    <View
      accessibilityRole="summary"
      style={{
        gap: 10,
        padding: 14,
        borderRadius: 14,
        borderWidth: 1,
        borderColor: withAlpha(tone, 0.3),
        backgroundColor: withAlpha(tone, 0.08),
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon scaleWithText name={approved ? "clock-3" : "circle-alert"} size={16} color={tone} />
        <Text style={{ ...fontStyle(theme, 600), fontSize: 15, color: c.fg, flexShrink: 1 }}>
          {machine
            ? t("sessionAdmission.needsDifferentMachineTitle")
            : (approved?.title ?? copy?.title ?? m.stuckTitle)}
        </Text>
      </View>
      {approved ? (
        <>
          <Text style={textStyle}>{approved.body}</Text>
          <Text style={textStyle}>{approved.next}</Text>
          {session.effectiveControl.state === "paused" ? (
            <Text style={textStyle}>{t("sessionAdmission.pausedNote")}</Text>
          ) : approved.action && approvedTarget && runOnApprovedMachine ? (
            <Button
              label={rechecking ? t("sessionAdmission.moving") : approved.action}
              variant="primary"
              busy={busy || rechecking}
              disabled={busy || rechecking}
              style={{ alignSelf: "flex-start" }}
              onPress={() => {
                if (recheckPending.current) return;
                recheckPending.current = true;
                setRechecking(true);
                setFailed(false);
                setMoveError(null);
                runOnApprovedMachine(approvedTarget.sandboxId)
                  .then(setMoveError, () => setFailed(true))
                  .finally(() => {
                    recheckPending.current = false;
                    setRechecking(false);
                  });
              }}
            />
          ) : null}
          {moveError ? (
            <Text
              accessibilityLiveRegion="polite"
              style={{ ...fontStyle(theme), fontSize: 13, color: c["status-failed"] }}
            >
              {start.machineChoiceError || moveError}
            </Text>
          ) : null}
        </>
      ) : machine ? (
        <>
          <Text style={textStyle}>{machine.explanation}</Text>
          <Text style={textStyle}>{machine.next}</Text>
          {start.canChooseMachine ? (
            <View
              style={{ gap: 6 }}
              accessibilityLabel={t("sessionAdmission.chooseAMachineForThisChat")}
            >
              {start.machineChoices.length === 0 ? (
                <Text style={textStyle}>{t("sessionAdmission.noMachineChoices")}</Text>
              ) : (
                start.machineChoices.map((choice) => (
                  <Button
                    key={choice.sandboxId}
                    label={
                      moving === choice.sandboxId
                        ? t("sessionAdmission.moving")
                        : machineDisplayName(t, choice)
                    }
                    busy={moving === choice.sandboxId}
                    disabled={busy || moving !== null}
                    style={{ alignSelf: "stretch" }}
                    onPress={() => {
                      setMoving(choice.sandboxId);
                      setMoveError(null);
                      start
                        .chooseMachine(choice)
                        .then(setMoveError, () =>
                          setMoveError(t("sessionAdmission.machineChangeFailed")),
                        )
                        .finally(() => setMoving(null));
                    }}
                  />
                ))
              )}
              <Text style={{ ...textStyle, fontSize: 13 }}>
                {t("sessionAdmission.savedMessageMachineNote")}
              </Text>
            </View>
          ) : null}
          {moveError ? (
            <Text
              accessibilityLiveRegion="polite"
              style={{ ...fontStyle(theme), fontSize: 13, color: c["status-failed"] }}
            >
              {start.machineChoiceError || moveError}
            </Text>
          ) : null}
        </>
      ) : copy ? (
        <>
          <Text style={textStyle}>{copy.body}</Text>
          {copy.next ? <Text style={textStyle}>{copy.next}</Text> : null}
          {/* The owner's own words already say it starts once resumed. */}
          {paused && !allowing ? (
            <Text style={textStyle}>{t("sessionAdmission.pausedNote")}</Text>
          ) : null}
        </>
      ) : (
        <Text style={textStyle}>{m.stuckBody}</Text>
      )}
      {failed ? (
        <Text
          accessibilityLiveRegion="polite"
          style={{
            ...fontStyle(theme),
            fontSize: 13,
            color: c["status-failed"],
          }}
        >
          {allowing ? t("sessionAdmission.allowFailed") : m.stuckRetryFailed}
        </Text>
      ) : null}
      {machine || approved || actionLabel === null || !runAction ? null : (
        <Button
          label={actionLabel}
          variant="primary"
          busy={busy || rechecking}
          disabled={busy || rechecking}
          style={{ alignSelf: "flex-start" }}
          onPress={() => {
            if (recheckPending.current) return;
            recheckPending.current = true;
            setRechecking(true);
            setFailed(false);
            runAction()
              .catch(() => setFailed(true))
              .finally(() => {
                recheckPending.current = false;
                setRechecking(false);
              });
          }}
        />
      )}
    </View>
  );
}

/**
 * Composer attachment chips: name, upload state, tap to retry a failure,
 * remove. Images show as pictures, loaded from the server when there is no
 * local photo (a restored draft, another device). `restoredResources` are
 * files restored into the composer from a saved draft.
 */
export function AttachmentChips({
  attachments,
  restoredResources,
  onRemoveRestoredResource,
  fileSource,
}: {
  attachments: NativeFileAttachmentsResult;
  restoredResources?: readonly ResourceRef[] | undefined;
  onRemoveRestoredResource?: ((index: number) => void) | undefined;
  /** Where stored files are read from; defaults to the attachments' own chat. */
  fileSource?: StoredFileSource | undefined;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const source = fileSource ?? attachments.fileSource;
  const items = useNativeComposerAttachments(
    source,
    attachments.attachments,
    onRemoveRestoredResource ? restoredResources : undefined,
  );
  const remove = (item: NativeComposerAttachment) =>
    item.restoredIndex === undefined
      ? attachments.remove(item.id)
      : onRemoveRestoredResource?.(item.restoredIndex);
  if (items.length === 0) return null;
  // On Android a ✕'s 48 dp frame reaches 10 dp past its tile's corner; the
  // next tile starts 8 dp beyond that (Material's spacing between targets).
  const spaced = platformTouchGap() > 0;
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        gap: spaced ? REMOVE_FRAME_OVERHANG + platformTouchGap() : 6,
        paddingHorizontal: 12,
        paddingTop: 10,
      }}
    >
      {items.map((item) => {
        const failed = item.status === "failed";
        const busy = item.status === "uploading" || item.status === "preparing";
        const video = item.kind === "video";
        if (video || (item.kind === "image" && (item.previewUri || item.file))) {
          // Photos show as photos, as on the web: a thumbnail with its state on
          // top. Videos get the same tile with their length, and a long upload
          // shows how far it is.
          const percent =
            item.status === "uploading" && item.progress !== undefined
              ? Math.round(item.progress * 100)
              : null;
          const label = failed
            ? t("native.timeline.sessionScreen.retryName", { name: item.name })
            : percent !== null
              ? t("native.timeline.sessionScreen.uploadingNamePercent", {
                  name: item.name,
                  percent,
                })
              : item.name;
          return (
            <View key={item.id} style={{ width: 56, height: 56 }}>
              <Pressable
                accessibilityRole={failed ? "button" : "image"}
                accessibilityLabel={label}
                disabled={!failed}
                onPress={() => void attachments.retry(item.id)}
                style={{
                  width: 56,
                  height: 56,
                  borderRadius: theme.radius.md,
                  overflow: "hidden",
                  borderWidth: 1,
                  borderColor: failed ? withAlpha(c["status-failed"], 0.6) : c.border,
                  backgroundColor: c["surface-2"],
                }}
              >
                {video ? (
                  <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
                    <Icon name="video" size={20} color={c["fg-muted"]} />
                    {item.durationSeconds !== undefined && !busy && !failed ? (
                      <Text
                        numberOfLines={1}
                        style={{
                          ...fontStyle(theme, 500),
                          position: "absolute",
                          left: 4,
                          right: 4,
                          bottom: 3,
                          textAlign: "center",
                          fontSize: 10,
                          fontVariant: ["tabular-nums"],
                          color: c["fg-muted"],
                        }}
                      >
                        {formatClock(item.durationSeconds * 1000)}
                      </Text>
                    ) : null}
                  </View>
                ) : (
                  <StoredFileImage
                    source={source}
                    file={item.file}
                    localUri={item.previewUri}
                    style={{ width: "100%", height: "100%" }}
                    fallback={
                      <View
                        style={{
                          flex: 1,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <Icon name="image" size={18} color={c["fg-subtle"]} />
                      </View>
                    }
                  />
                )}
                {busy || failed ? (
                  <View
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      right: 0,
                      bottom: 0,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: failed
                        ? withAlpha(c["status-failed"], 0.35)
                        : "rgba(0,0,0,0.35)",
                    }}
                  >
                    {percent !== null ? (
                      <Text
                        style={{
                          ...fontStyle(theme, 600),
                          fontSize: 12,
                          fontVariant: ["tabular-nums"],
                          color: "#FFFFFF",
                        }}
                      >
                        {`${percent}%`}
                      </Text>
                    ) : busy ? (
                      <ActivityIndicator size="small" color="#FFFFFF" />
                    ) : (
                      <Icon name="rotate-ccw" size={16} color="#FFFFFF" />
                    )}
                  </View>
                ) : null}
              </Pressable>
              <RemoveAttachmentButton
                placement="corner"
                accessibilityLabel={t("native.timeline.sessionScreen.removeName", {
                  name: item.name,
                })}
                onPress={() => remove(item)}
              />
            </View>
          );
        }
        return (
          <View
            key={item.id}
            style={{
              flexDirection: "row",
              alignItems: "center",
              borderRadius: theme.radius.sm,
              borderWidth: 1,
              borderColor: failed ? withAlpha(c["status-failed"], 0.4) : c.border,
              paddingLeft: 8,
              backgroundColor: c["surface-2"],
            }}
          >
            <Pressable
              hitSlop={TEXT_CONTROL_SLOP}
              accessibilityRole="button"
              accessibilityLabel={
                failed
                  ? t("native.timeline.sessionScreen.retryName", { name: item.name })
                  : item.name
              }
              disabled={!failed}
              onPress={() => void attachments.retry(item.id)}
              style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 4 }}
            >
              {busy ? <ActivityIndicator size="small" color={c["fg-subtle"]} /> : null}
              <Text
                numberOfLines={1}
                style={{
                  ...fontStyle(theme),
                  maxWidth: 160,
                  fontSize: theme.size.xs,
                  color: failed ? c["status-failed"] : c["fg-muted"],
                }}
              >
                {item.name}
                {failed ? t("native.timeline.sessionScreen.tapToRetrySuffix") : ""}
              </Text>
              {item.status === "uploading" && item.progress !== undefined ? (
                <Text
                  style={{
                    ...fontStyle(theme),
                    fontSize: theme.size.xs,
                    fontVariant: ["tabular-nums"],
                    color: c["fg-subtle"],
                  }}
                >
                  {`${Math.round(item.progress * 100)}%`}
                </Text>
              ) : null}
            </Pressable>
            <RemoveAttachmentButton
              placement="inline"
              accessibilityLabel={t("native.timeline.sessionScreen.removeName", {
                name: item.name,
              })}
              onPress={() => remove(item)}
            />
          </View>
        );
      })}
    </View>
  );
}

/** The remove control's round mark, the same on a picture's corner and in a file's chip. */
const REMOVE_MARK = 20;
/** Where a picture's remove mark sits on Android: just inside its corner. */
const REMOVE_CORNER_INSET = 4;
/**
 * How far a picture's 48 dp remove frame reaches past its tile on Android:
 * half the frame, less the mark's half and its inset.
 */
const REMOVE_FRAME_OVERHANG = 48 / 2 - REMOVE_MARK / 2 - REMOVE_CORNER_INSET;

/**
 * Removes one draft attachment. One look for every kind: a small round mark
 * on the surface colour with the border and a muted ×, sitting on a picture's
 * corner or at the end of a file's chip, with a whole touch target centred on
 * the mark (44 pt on iOS, 48 dp on Android). On iOS a picture's mark sits on
 * its corner; on Android just inside it, so the larger frame stays clear of
 * the next tile.
 */
function RemoveAttachmentButton({
  placement,
  accessibilityLabel,
  onPress,
}: {
  placement: "corner" | "inline";
  accessibilityLabel: string;
  onPress: () => void;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const frame = placement === "corner" ? REMOVE_MARK : 28;
  const spaced = platformTouchGap() > 0;
  const corner = spaced ? REMOVE_CORNER_INSET : -6;
  return (
    <Pressable
      testID="remove-attachment"
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      hitSlop={touchTargetSlop(frame, frame, platformTouchTarget())}
      style={{
        width: frame,
        height: frame,
        alignItems: "center",
        justifyContent: "center",
        ...(placement === "corner" ? { position: "absolute", top: corner, right: corner } : {}),
      }}
    >
      <View
        testID="remove-attachment-mark"
        style={{
          width: REMOVE_MARK,
          height: REMOVE_MARK,
          borderRadius: REMOVE_MARK / 2,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: c["surface-1"],
          borderWidth: 1,
          borderColor: c.border,
        }}
      >
        <Icon name="x" size={12} color={c["fg-muted"]} />
      </View>
    </Pressable>
  );
}

/** The web composer's draft-conflict line: keep this device's draft or take the other. */
function DraftConflictStrip(props: {
  messages?: Partial<ChatComposerMessages> | undefined;
  onResolve: (choice: "keep_mine" | "use_remote") => void;
}) {
  const theme = useNativeTimelineTheme();
  const t = useOpenGeniText();
  const c = theme.colors;
  const messages = { ...defaultChatComposerMessages(t), ...props.messages };
  const text = { ...fontStyle(theme), fontSize: theme.size.xs, color: c["status-failed"] };
  return (
    <View
      accessibilityRole="alert"
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 16,
        paddingTop: 12,
      }}
    >
      <Text style={{ ...text, flexGrow: 1, flexShrink: 1, flexBasis: 180 }}>
        {messages.draftConflict}
      </Text>
      <Pressable
        accessibilityRole="button"
        hitSlop={TEXT_CONTROL_SLOP}
        onPress={() => props.onResolve("use_remote")}
      >
        <Text style={{ ...text, textDecorationLine: "underline" }}>{messages.useOtherDraft}</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        hitSlop={TEXT_CONTROL_SLOP}
        onPress={() => props.onResolve("keep_mine")}
      >
        <Text
          style={{
            ...text,
            ...fontStyle(theme, 500),
            color: c["status-failed"],
            textDecorationLine: "underline",
          }}
        >
          {messages.keepMine}
        </Text>
      </Pressable>
    </View>
  );
}

/**
 * Asked when Stop would also end working agents or running commands: says
 * what it would end, with Cancel (keep them) and Stop (end everything).
 * Nothing has stopped while it shows.
 */
function StopConfirmStrip(props: {
  confirmation: ComposerStopConfirmation;
  messages?: Partial<ChatComposerMessages> | undefined;
  stopping: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const theme = useNativeTimelineTheme();
  const t = useOpenGeniText();
  const c = theme.colors;
  const messages = { ...defaultChatComposerMessages(t), ...props.messages };
  const description = messages.stopConfirmDescription?.(props.confirmation) ?? "";
  return (
    <View
      accessibilityRole="alert"
      accessibilityLabel={messages.stopConfirmLabel}
      testID="stop-confirm"
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 16,
        paddingTop: 12,
      }}
    >
      <Text
        style={{
          ...fontStyle(theme),
          fontSize: theme.size.sm,
          color: c.fg,
          flexGrow: 1,
          flexShrink: 1,
          flexBasis: 180,
        }}
      >
        {description}
      </Text>
      <View style={{ flexDirection: "row", gap: 8, marginLeft: "auto" }}>
        <Button label={messages.cancel} onPress={props.onCancel} />
        <Button
          label={messages.stopConfirmAction ?? messages.stopAriaLabel}
          variant="destructive"
          disabled={props.stopping}
          busy={props.stopping}
          onPress={props.onConfirm}
        />
      </View>
    </View>
  );
}

/** Polls the session's commands only while the panel is open, as web does. */
function NativeSessionCommands(props: {
  client: ChatClient<OpenGeniClient>;
  workspaceId: string;
  sessionId: string;
}) {
  const { client, workspaceId, sessionId } = props;
  const [commands, setCommands] = useState<SessionBackgroundCommand[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const load = useCallback(async () => {
    try {
      const response = await client.listSessionBackgroundCommands(workspaceId, sessionId);
      setCommands(response.commands);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error(String(cause)));
    } finally {
      setLoading(false);
    }
  }, [client, sessionId, workspaceId]);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 3_000);
    return () => clearInterval(timer);
  }, [load]);
  const cancel = useCallback(
    async (commandId: string) => {
      await client.cancelSessionBackgroundCommand(workspaceId, sessionId, commandId);
      await load();
    },
    [client, load, sessionId, workspaceId],
  );
  return <SessionCommandsList commands={{ commands, loading, error, cancel }} />;
}

function renderSharedComposer(props: SessionComposerProps): ReactNode {
  return <SessionComposer {...props} />;
}
