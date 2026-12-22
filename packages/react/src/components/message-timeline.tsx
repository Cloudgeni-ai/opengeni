import { QUESTION_NAV_MARGIN_PX, questionNavTarget } from "../timeline/question-nav-model";
import { timelineGroupIndexAtSequence } from "../timeline/focus-sequence";
import { displayedUserMessageText } from "../timeline/file-only-message";
import { isOwnSendItem } from "../timeline/own-send";
import { RollingActivity } from "../timeline/rolling-activity";
import {
  clusterIsSettled,
  compactedLandmarkCount,
  durationBetween,
  flattenActivityItems,
  isPreparingWork,
  timelineTurnsWithOutput,
  timelineTurnsWithUnloadedSteps,
  activityHasUnloadedSteps,
  turnGroupHasUnloadedSteps,
  readableWorkDefaultOpen,
  readableWorkHasDetails,
  readableWorkIsEmpty,
  readableWorkShowsPreview,
  readableWorkStatus,
} from "../timeline/work-presentation";
import { useErrorMessage } from "../lib/error-message";
import { resolveAgentSignals, type AgentSignals } from "../session-agents-model";
import { formatElapsed } from "../timeline/turn-summary";
import { ActivityNoteTextContext } from "../timeline/activity-rail";
import { TurnStepsAction, TurnStepsLoader } from "../timeline/turn-steps";
import { timelineGroupContainsPresentedImage } from "../timeline/presented-image";
import {
  isTimelineSearchTarget,
  TimelineSearchRevealContext,
  useTimelineSearchNavigation,
  type TimelineSearchTarget,
} from "./timeline-search";
import { GenieLoadingOptionsContext, type GenieLoadingOptions } from "../timeline/genie-loading";
import { useTimelinePauses } from "../timeline/use-timeline-pauses";
import { latestReplyId } from "../app/lib/latest-reply";
import { ChildSessionLink } from "./child-session-link";
import { useStartupDetails } from "../timeline/startup-preference";
import { compactionPresentation } from "../timeline/compaction-copy";
import type {
  DraftTimelineAnnotation,
  MediaGenerationResult,
  ResourceRef,
  SessionEvent,
  SessionStatus,
} from "@opengeni/sdk";
import { dequal } from "dequal/lite";
import {
  ArrowDownIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  AudioLinesIcon,
  BotIcon,
  CalendarClockIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  CornerDownRightIcon,
  FolderGit2Icon,
  PauseCircleIcon,
  PauseIcon,
  MessageCircleQuestionIcon,
  PencilLineIcon,
  PlayIcon,
  ShrinkIcon,
  TargetIcon,
  Trash2Icon,
  TriangleAlertIcon,
  XCircleIcon,
  ZapIcon,
} from "lucide-react";
import type { ComponentType, CSSProperties } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  Component,
  Fragment,
  createContext,
  lazy,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { cn } from "../lib/cn";
import { inertProps } from "../lib/inert";
import { FLOATING_CONTROLS_MIN_VIEWPORT_PX } from "../lib/phone-touch";
import {
  MessageSenderContext,
  MessageSenderSlot,
  type RenderMessageSender,
} from "../timeline/message-sender";
import { formatClockTime, formatRelativeTime, truncate } from "../lib/format";
import { prefersReducedMotion } from "../lib/motion";
import { copySelectionWithoutPageStyles } from "../lib/selection-clipboard";
import {
  invokeOlderHistoryLoaderWithReceiptCapture,
  type OlderHistoryLoadReceipt,
  type OlderHistoryLoader,
} from "../older-history";
import { InlineMarkdown, Markdown, type MarkdownProps } from "./markdown";
import { OpenGeniLinkProvider, type OpenGeniLinkResolver } from "./open-geni-links";
import type { ArtifactLinkScope } from "./artifact-link-scope";
import {
  TimelineBeforeLayout,
  captureTimelineAnchor,
  timelineAnchorCorrection,
  timelineHasSelection,
  type TimelineAnchor,
} from "./timeline-anchor";
import { useReadingProgress } from "./timeline-reading-progress";
import {
  animateTimelineSettlement,
  captureTimelineSettlement,
  type TimelineSettlement,
} from "./timeline-settlement";
import {
  UserMessageBody,
  UserMessageDisclosureProvider,
  type UserMessageDisclosureContextValue,
  type UserMessageDisclosureLabels,
} from "./user-message-body";
import {
  createTipFollowState,
  readerScrollUpPx,
  tipFollowCancel,
  tipFollowCompensateViewportShrink,
  tipFollowObserveContentShrink,
  tipFollowStep,
  supportsScrollEndEvent,
  TIP_FOLLOW_READER_UP_EPS_PX,
  TIP_FOLLOW_SHRINK_EPS_PX,
  type TipFollowContentShrinkBaseline,
  type TipFollowState,
} from "./tip-follow";
import {
  ActivityRail,
  automationRunOutcomesOnly,
  buildTimeline,
  defaultToolRegistry,
  groupTimeline,
  LightboxProvider,
  type TimelineLivePause,
  type ActivityItem,
  type AgentMessageItem,
  type AuthNeededItem,
  type ContextCompactionItem,
  type GoalItem,
  type HumanInputItem,
  type MachineInputBatchItem,
  type NoticeItem,
  type TimelineGroup,
  type TimelineItem,
  type TimelineAnnotationSourceDescriptor,
  type RetainedArtifactLoader,
  type RetainedScreenshotLoader,
  type VideoArtifactPlaybackLoader,
  type ToolRegistry,
  type TurnSummaryFacetConfiguration,
  type TurnSummaryOptions,
  type TurnSummaryStatus,
  type UserMessageItem,
  type FoldRestingState,
  type WorkerCompletionItem,
  ActivityDisclosure,
  FoldMemoryProvider,
  inheritFoldRestingState,
  TurnSummary,
  useFoldMemory,
  useTurnSettleOpen,
} from "../timeline";
import { CopyHoverFrame } from "./copy-button";
import { SecretAnswerChip } from "./secret-ref-chip";
import { secretAnswerLabel } from "../human-input-model";
import {
  agentWorkHumanInputSummary,
  isAgentWorkHumanInput,
} from "../timeline/agent-work-human-input";
import { TimelineAnnotationSourceRootContext } from "./timeline-annotation-reveal-context";
import { annotationQuoteText } from "../timeline/annotation-model";
import { GeneratedVideoPlayer } from "./generated-video-player";
import {
  MACHINE_INPUT_META,
  agentMemberSessionId,
  agentMemberText,
  agentMemberTitle,
  automationRunLine,
  cleanMachineInputSummary,
  isAgentMember,
  isAutomationRunBatch,
  machineInputBatchLabel,
  machineInputSummaryIsUseful,
  readableMachineInputSource,
} from "./machine-input-display";
import { AgentRow, AgentRowSection, AgentRowText } from "../timeline/agent-row";
import {
  AgentIdentityProvider,
  useAgentIdentity,
  type ResolveSessionTitle,
} from "../timeline/agent-identity";
import type { AgentTitleParts } from "../timeline/platform-activity-presentation";
import {
  goalLandmarkText,
  groupMachineInputMembers,
  workerCompletionPresentation,
  workerCompletionSections,
} from "../timeline/landmark-model";
import { SESSION_STATUS_META, StatusDot } from "./session-status";
import { sessionStatusItemDisplayStatus } from "../session-status-model";
import {
  noticeApprovalAnswered,
  noticeDisplayText,
  noticeIsResolvedApproval,
  noticeTone,
} from "../timeline/notice-presentation";
import { TimelineComputeLabelProvider } from "../timeline/compute-label";
import { TimelineSkillTitlesProvider } from "../timeline/skill-titles";
import { knownSkillTitles } from "../timeline/tool-presentation";
import { ProviderLogoProvider } from "../timeline/provider-logo";
import { EntranceAnimationProvider, useEntranceAnimation } from "../timeline/entrance";
import {
  AllowanceExhaustedRow,
  AllowancePresentationProvider,
  type RenderAllowanceExhausted,
} from "../timeline/allowance-exhausted-row";
import { SessionUsageLimitRow } from "../timeline/session-usage-limit-row";
import { LearningRefusalRow } from "../timeline/learning-refusal-row";
import { CardRequiredRow } from "../timeline/card-required-row";
import type { AllowanceLabels } from "../usage/allowance-copy";
import { SeenActivityIdsProvider } from "../timeline/seen-activity-ids";
import { TimelineAnnotationCards } from "./timeline-annotations";
import { TooltipProvider } from "./tooltip";
import { ShimmerText } from "../timeline/shimmer-text";
import { useOpenGeniText, type OpenGeniText } from "../messages/runtime";
import { useShowPurchasePrompts } from "../lib/purchase-presentation";
import { isChunkLoadError } from "../lib/chunk-load-error";
import { LazyPart } from "./lazy-part";
import { MessageAttachments } from "./message-attachments";
import { LoadFailureNotice } from "./load-failure-notice";
import { AuthNeededRow, type AuthNeededRecoveryHandler } from "./auth-needed-row";
import type { MarkdownInteractiveBlock } from "./markdown";

const TimelineAnnotationSelection = lazy(() => import("./timeline-annotation-selection"));
const TimelineAnnotationMarkers = lazy(() => import("./timeline-annotation-markers"));

export type MessageTimelineProps = {
  /** Exact durable search hit; clearing it removes highlighting without moving the reader. */
  searchTarget?: TimelineSearchTarget | null | undefined;
  /**
   * A durable event sequence to open on once (an inbox item's or notification's
   * moment): the timeline lands on the row that holds it, or the nearest row
   * before it, instead of the latest message. Load the window around it first.
   */
  focusSequence?: number | null | undefined;
  /** Localized user-message disclosure actions, including custom UserMessageBody renderers. */
  userMessageDisclosureLabels?: UserMessageDisclosureLabels | undefined;
  /** Raw session events (projected internally) … */
  events?: SessionEvent[] | undefined;
  /** … or pre-projected items (e.g. from `useSessionEvents().timeline`). */
  items?: TimelineItem[] | undefined;
  /** Current session status (reserved; tip "Working…" chrome removed for now). */
  status?: SessionStatus | null | undefined;
  /**
   * The session's live Pause, from its effective control
   * (`timelineLivePause(session.effectiveControl)`). A turn still open under a
   * pause reads "Paused" with its clock stopped, and paused time is not
   * counted as work. Omit to rely on the session's events alone, which do not
   * show a pause of an ancestor or the workspace that interrupted nothing.
   */
  pause?: TimelineLivePause | null | undefined;
  /** Host-owned controls beside Copy and the timestamp on settled message rows. */
  renderMessageActions?: ((item: AgentMessageItem | UserMessageItem) => ReactNode) | undefined;
  /**
   * Who sent a person's message, drawn above its bubble. Called only for
   * messages that carry a sender; return null for the viewer's own messages
   * or when the host has no identity to show. Omit to show no senders.
   */
  renderMessageSender?: RenderMessageSender | undefined;
  /** Plug a markdown renderer for message bodies (e.g. streamdown). */
  renderMessageText?:
    | ((
        text: string,
        item: AgentMessageItem | UserMessageItem,
        context: { searchTarget: TimelineSearchTarget | null },
      ) => ReactNode)
    | undefined;
  /**
   * Render assistant `opengeni-html` / `opengeni-site` fences in the default
   * message renderer (`SessionConversation` supplies the inline Site preview).
   */
  renderInteractiveBlock?: MarkdownProps["renderInteractiveBlock"];
  /** Drill into a spawned worker session. */
  onOpenSession?: ((sessionId: string) => void) | undefined;
  /**
   * Name the agents this session spawns, messages, and hears from. Return the
   * current display title for a session id, or null when unknown; the
   * timeline falls back to the title given at spawn, then to generic copy.
   * Keep the function identity stable across renders.
   */
  resolveSessionTitle?: ResolveSessionTitle | undefined;
  /**
   * Deep-link a memory row (a `memory.saved` / `memory.corrected` step) to its
   * record in the host's memory pane. Opt-in, exactly like `onReconnect`: the
   * library draws no "View in memory" affordance without a handler — the memory
   * row is then non-interactive rich content. This is the switch that makes the
   * deep-link a first-party Opengeni capability without other SDK consumers
   * opting into it. The app supplies it (it owns routing to the memory pane).
   */
  onMemoryClick?: ((memoryId: string) => void) | undefined;
  /**
   * Start the reconnect flow when a tool needs its connection reauthorized. The
   * app supplies this (it owns the SDK client + workspace): it typically kicks
   * off `startConnectionOAuth` and redirects, or routes to credential entry.
   * Rejecting surfaces a calm inline error on the card; the library never draws
   * a Reconnect button without a handler to run it.
   */
  onReconnect?: AuthNeededRecoveryHandler | undefined;
  /** Host-owned inline connection setup. Return undefined to use the default recovery card. */
  renderAuthNeeded?: ((item: AuthNeededItem) => ReactNode | undefined) | undefined;
  /**
   * Replace the "usage limit reached" row shown when a workspace or member
   * usage allowance stops work (an `allowance_exhausted` refusal). Receives the
   * typed refusal (scope, reset time) and the default row; return undefined to
   * keep the default. Use it to point people at your own plan or admin page.
   */
  renderAllowanceExhausted?: RenderAllowanceExhausted | undefined;
  /** Replace the words of the default "usage limit reached" row. */
  allowanceExhaustedLabels?: Partial<AllowanceLabels> | undefined;
  /**
   * Decide which durable authentication notices this timeline presents.
   * Defaults to showing every notice. Embedded hosts can suppress notices for
   * credentials they manage elsewhere without discarding the underlying event.
   */
  shouldRenderAuthNeeded?: ((item: AuthNeededItem) => boolean) | undefined;
  /**
   * Resolve a provider domain (from a reconnect card) to a logo URL the host
   * serves itself — the app maps it through its catalog + `catalogAssetUrl`.
   * Return null/undefined to fall back to a calm monogram. The library never
   * fetches an off-origin favicon (CSP + privacy); an unresolved logo is a
   * monogram, not an external image.
   */
  resolveProviderLogo?: ((providerDomain: string) => string | null | undefined) | undefined;
  /**
   * The tool-renderer registry that resolves how each tool call is drawn.
   * Defaults to {@link defaultToolRegistry}; pass a registry from
   * `createDefaultToolRegistry({ entries })` to add custom tool renderers.
   */
  toolRegistry?: ToolRegistry | undefined;
  /**
   * Open Opengeni object links the agent writes in replies and progress notes:
   * `artifact:<file>`, `sandbox:<path>`, editable artifacts, and Sites. Return
   * a host URL (`{ href }`) or action (`{ open }`); unhandled targets render as
   * unavailable text instead of a console link that 404s inside the host.
   * Applies to the default message renderer and to any `Markdown` a custom
   * `renderMessageText` renders. `SessionConversation` supplies file and
   * sandbox downloads by default. For sent images, set `openImageAttachments: true`
   * on the file resolution to use it instead of the lightbox.
   */
  resolveLink?: OpenGeniLinkResolver | undefined;
  /**
   * Reads in the conversation's workspace: workspace-less `artifact:` links
   * resolve through it, and the files sent with each user message load from
   * it (`getFile` and `createFileDownloadUrl`), shown above the message the
   * way they looked in the composer. `SessionConversation` supplies it.
   */
  artifactScope?: ArtifactLinkScope | undefined;
  /** Resolve opaque retained screenshot receipts through the authenticated host SDK. */
  loadRetainedScreenshot?: RetainedScreenshotLoader | undefined;
  /** Resolve permanent workspace image/file receipts through the authenticated host SDK. */
  loadRetainedArtifact?: RetainedArtifactLoader | undefined;
  /** Mint short-lived native playback sources for retained generated videos. */
  loadVideoArtifactPlayback?: VideoArtifactPlaybackLoader | undefined;
  /**
   * Display name of the session's active compute target (Connected Machine or
   * cloud sandbox). When set, exec_command collapsed previews prefix `on {label}`.
   */
  computeLabel?: string | null | undefined;
  /** Customize collapsed turn facets for this timeline instance. */
  genieLoading?: GenieLoadingOptions | undefined;
  turnSummary?: TurnSummaryOptions | undefined;
  /**
   * Show how the agent works on each turn row. Defaults to true. With `false`
   * a row is only its plain status ("Working · 8s", "Worked for 8s"): no live
   * step under it and no step facets (yours included). The steps stay behind
   * the row for anyone who opens it. An object reads only its `turnDetail`
   * switch. `SessionConversation` and `NativeSessionScreen` pass their own
   * `agentSignals` here.
   */
  agentSignals?: AgentSignals | undefined;
  /** Follow new events when pinned to the bottom. Defaults to true. */
  autoFollow?: boolean | undefined;
  /**
   * Return to the latest message on the viewer's own send. Defaults to true
   * when `autoFollow` is enabled. Set false to keep their reading position
   * without disabling live following or Jump to latest.
   */
  followOwnSend?: boolean | undefined;
  /**
   * Show, above each of the person's messages, a chip for every repository
   * that message attached to the chat (picked in the composer or named in
   * its text). Off by default; the Opengeni app turns it on.
   */
  showMessageRepositories?: boolean | undefined;
  /** Capture a same-row text selection into the host's canonical composer draft. */
  onAnnotate?: ((annotation: DraftTimelineAnnotation) => void) | undefined;
  /**
   * Hide the floating "Back to your message" pill while the timeline viewport
   * is shorter than this (px), e.g. a narrow embed above a decision card.
   * Defaults to 0 (always available).
   */
  questionNavMinViewportHeight?: number | undefined;
  /**
   * Phone layout: "Back to your message" and "Jump to latest" stack at the
   * right edge (↑ above ↓) just above the bottom, and the end of the list
   * leaves room for controls the host floats over the timeline's bottom edge
   * (see SessionChrome `floatingSignals`). Off by default.
   */
  floatingControls?: boolean | undefined;
  /** Composer draft quotes currently attached to the next send. */
  draftAnnotations?: readonly DraftTimelineAnnotation[] | undefined;
  /** Open the composer review list for one numbered draft badge. */
  onDraftAnnotationSelect?: ((id: string) => void) | undefined;
  /** Older durable history exists above the current window (see useSessionEvents). */
  hasOlder?: boolean | undefined;
  /** An older window is being fetched; shows the quiet top shimmer. */
  loadingOlder?: boolean | undefined;
  /**
   * Called when older history should backfill. Existing void, synchronous-value,
   * and arbitrary-promise callbacks remain supported. Receipt-aware loaders
   * preserve committed-page direction through wrappers and bounded windows.
   */
  onLoadOlder?: OlderHistoryLoader | undefined;
  /** Jump to the durable session start (bounded oldest window, no middle). */
  onJumpToStart?: (() => void | Promise<void>) | undefined;
  /** True while the oldest window is loading. */
  loadingOldest?: boolean | undefined;
  /** Newer durable history exists below the current (history) window. */
  hasNewer?: boolean | undefined;
  /** A newer history page is being fetched. */
  loadingNewer?: boolean | undefined;
  /** Page forward through history. Return the request promise to enable inline error/retry. */
  onLoadNewer?: (() => unknown) | undefined;
  /**
   * Reload the live tip window. When omitted, Jump to latest only re-pins and
   * scrolls the in-memory window.
   */
  onJumpToLatest?: (() => void | Promise<void>) | undefined;
  /** @deprecated Retained for source compatibility; contextual prompt navigation
   * uses only mounted prompts and never invokes this global resolver. */
  onJumpToLatestQuestion?: (() => Promise<number | null>) | undefined;
  /** Host-owned content appended after timeline groups, such as startup progress. */
  trailingState?: ReactNode | undefined;
  /**
   * Session-failure event ids the host shows itself with their actions, such
   * as a failed-session banner with Retry. Each failure is shown once: their
   * turns keep a quiet "Failed" and the timeline does not repeat their text.
   */
  presentedFailureEventIds?: readonly string[] | undefined;
  emptyState?: ReactNode | undefined;
  className?: string | undefined;
};

/**
 * Scroll ownership, from first principles. Everything the events hook has
 * loaded is mounted — no tip-lock window, no per-frame progressive reveal.
 * (The in-memory window is already byte/count-bounded by useSessionEvents, and
 * rows are memoized, so a full mount is cheap; the drip-feed machinery this
 * replaces was the "content is hidden, then pops in in batches" wobble.)
 *
 * Scroll invariant (tip-follow camera — see `./tip-follow.ts`):
 * - Load/remount: hidden until tip is hard-snapped across a short settle; then
 *   reveal. Live tip: DOM growth advances the pinned viewport by the same
 *   amount, so rendered content is visible immediately. Only debt that already
 *   existed before the growth goes through the camera ease.
 * - One continuous follow while hot (faster τ when behind); sleeps when cold.
 * - While pinned, tip-debt from growth/collapse must NEVER unpin — only
 *   wheel/keys/pointer-armed scroll-up, or a settled scrollend away from the
 *   tip while the tip-follow camera is idle (Vimium / unfocused PageUp).
 *   Moving the view is the only reader signal for follow: focus and clicks
 *   inside the conversation (a card's buttons, Copy, a menu) never unpin, so
 *   answering one approval after another keeps the newest card in view. A
 *   text selection (content must not move under it) and an in-place
 *   disclosure toggle (it keeps its place) are the two non-scroll exceptions.
 *   Height shrink compensates scrollTop by Δh (collapse owns motion); tip-ease
 *   pauses briefly so the two don't fight. Programmatic camera writes are
 *   tagged so their scroll echoes never count as leave.
 * - overflow-anchor off while pinned so the browser cannot instant-correct.
 * - Scrolled up → history prepends restore via the retained group anchor
 *   (offsetTop delta); loadOlder can truncate the tip, so scrollHeight delta
 *   alone is wrong. Late layout while unpinned stays browser-owned.
 */
const PIN_THRESHOLD_PX = 48;
/**
 * A pinned timeline can still have meaningful pre-existing debt while the
 * tip-follow camera catches up. Surface the existing explicit jump once that
 * debt is large enough to be useful, without flashing the control for ordinary
 * line-sized streaming movement.
 */
const JUMP_TO_LATEST_CATCHUP_DEBT_PX = 240;
/**
 * Floating timeline navigation: two identical small round arrow buttons at fixed
 * spots, centered on the conversation. Back to your message floats 12px below
 * the top edge, or just below an expanded work-header strip while that strip is
 * pinned (32px, 44px on coarse pointers) so the strip stays a full-width
 * target. Jump to latest floats 12px above the bottom edge. They never dodge
 * the content beneath them (floating over a sliver of text is fine), so they
 * cannot wander as rows stream in or the host resizes. Coarse pointers get a
 * larger invisible hit area instead of a larger button.
 */
const NAV_BUTTON_CLASS =
  "pointer-events-auto relative inline-flex size-8 items-center justify-center rounded-full border border-og-border bg-og-surface-3/90 text-og-fg-muted shadow-og-md backdrop-blur hover:border-og-border-strong hover:text-og-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-og-accent pointer-coarse:before:absolute pointer-coarse:before:-inset-1.5 pointer-coarse:before:content-['']";
const NAV_FADE = {
  initial: { opacity: 0 },
  animate: { opacity: 1 },
  exit: { opacity: 0 },
  transition: { duration: 0.15, ease: "easeOut" },
} as const;
/**
 * Prefetch older history when the top sentinel is this far from the viewport.
 * After a page loads we stay cool until the reader leaves this band (scrolls
 * down into content) — never re-fire from continued scroll toward y=0.
 */
const OLDER_PREFETCH_MARGIN_PX = 400;
const OLDER_PREFETCH_ROOT_MARGIN = `${OLDER_PREFETCH_MARGIN_PX}px 0px 0px 0px`;
const MESSAGE_BUBBLE_CLASS =
  "w-fit max-w-full min-w-0 rounded-og-lg rounded-br-og-xs border border-og-border bg-og-surface-2 px-4 py-2.5 text-og-md leading-6 text-og-fg";
const WAITING_PILL_CLASS =
  "border-og-status-waiting/35 bg-og-status-waiting/10 text-og-status-waiting";
const LOADING_CHIP_CLASS =
  "pointer-events-none inline-flex items-center rounded-full border border-og-border bg-og-surface-3/90 px-3 py-1 text-og-control font-medium shadow-og-md backdrop-blur";
/** How long live progress notes take to fold into (or out of) their work row. */
const LIVE_NOTE_FOLD_MS = 220;
/** The timeline list's `gap-5`; a folded note gives it back with `-mt-5`. */
const LIVE_NOTE_GAP_PX = 20;
/** The scroller's `pb-6`: the room below the last row at the true end. */
const END_ROOM_PX = 24;
/**
 * The `h-6.75` end spacer kept under controls floating over the bottom edge:
 * with `pb-6`, 51px, so the last row clears the 32px controls 7px up by 12px.
 */
const FLOATING_ROOM_PX = 27;
/** Longest a bottom-space loan waits for an opening work list to grow into it. */
const LIVE_NOTE_RESERVE_MS = 700;
/** Lets a live work disclosure report whether it is open (see `reportLiveFold`). */
const LiveNoteFoldContext = createContext<((workId: string, open: boolean) => void) | null>(null);
/** False when the host hides agent signals: turn rows then show only their status. */
const AgentSignalsContext = createContext(true);

/** Whether user messages show the repositories they attached (`showMessageRepositories`). */
const MessageRepositoriesVisibleContext = createContext(false);
/** The newest agent reply keeps its actions shown on touch; older ones fold them. */
const LatestAgentMessageContext = createContext<string | null>(null);
/** Turns whose steps are not all loaded, for `TurnSummaryContext.unloadedSteps`. */
const UnloadedStepTurnsContext = createContext<ReadonlySet<string>>(new Set());
const STATUS_ONLY_FACETS = { replace: [] } as const satisfies TurnSummaryFacetConfiguration;

// State: 0 underfill retry, 1 prefetch pending, 2 compatibility-settled,
// 3 explicit no-progress waiting to become an underfill retry.
// The tuple identity is the exact request ownership fence. The boundary may rebase
// forward while that request is pending when a bounded live-tail append evicts
// its former oldest row. First-party loaders mark the exact owner when their
// older page commits; retained direction is the fallback for other hosts.
type OlderLoadAttempt = [
  boundary: string | undefined,
  state?: number,
  receipt?: OlderHistoryLoadReceipt,
];

function invokeOlderLoad(
  load: OlderHistoryLoader,
  noProgress: () => void,
  attempt: OlderLoadAttempt,
  preserveTail = false,
): 1 | undefined {
  try {
    // Receipt creation is captured synchronously through legacy wrappers such
    // as `() => void loadOlder()`, even when the wrapper discards the return.
    const result = invokeOlderHistoryLoaderWithReceiptCapture(
      load,
      (receipt) => {
        attempt[2] = receipt;
      },
      preserveTail,
    ) as OlderHistoryLoadReceipt | PromiseLike<unknown> | unknown;
    const receipt =
      attempt[2] ??
      (typeof (result as { committed?: unknown } | undefined)?.committed === "boolean"
        ? (result as OlderHistoryLoadReceipt)
        : undefined);
    if (receipt) {
      attempt[2] = receipt;
      void receipt.then(
        (value) => value === false && !receipt.committed && noProgress(),
        noProgress,
      );
      return 1;
    }
    if (typeof (result as PromiseLike<unknown> | undefined)?.then != "function") {
      return;
    }
    void (result as PromiseLike<unknown>).then(
      (value) => value === false && noProgress(),
      noProgress,
    );
  } catch {
    noProgress();
  }
  return 1;
}

/**
 * Pinned = the viewport bottom is within PIN_THRESHOLD_PX of the content
 * bottom. When the scroll range itself is shorter than the threshold, the
 * whole range would count as "at the bottom" and the reader could never unpin
 * to reach older history — so the effective threshold shrinks to the range,
 * making the very top of a short window count as scrolled up. A window that
 * cannot scroll at all is always pinned.
 */
function maxScrollOf(node: HTMLElement): number {
  // Browser layout guarantees scrollHeight is at least clientHeight.
  return node.scrollHeight - node.clientHeight;
}

/**
 * React bubbles events from portaled content (a card's setup dialog, a menu)
 * through the timeline's handlers although that content is outside the
 * scroller. Only events from the scroller's own DOM are reader intent.
 */
function eventFromScrollerDom(event: {
  target: EventTarget | null;
  currentTarget: EventTarget | null;
}): boolean {
  return (
    event.currentTarget instanceof Node &&
    event.target instanceof Node &&
    event.currentTarget.contains(event.target)
  );
}

/**
 * Wheel bubbled from a nested overflow scroller that can still move up — not
 * timeline intent (code blocks / notice `<pre>`).
 */
function wheelConsumedByNestedScrollable(event: {
  deltaY: number;
  target: EventTarget | null;
  currentTarget: EventTarget | null;
}): boolean {
  if (event.deltaY >= 0) {
    return false;
  }
  let el = event.target instanceof Element ? event.target : null;
  const root = event.currentTarget instanceof Element ? event.currentTarget : null;
  while (el && el !== root) {
    if (el instanceof HTMLElement) {
      const style = getComputedStyle(el);
      const overflowY = style.overflowY;
      if (
        (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") &&
        el.scrollHeight > el.clientHeight + 1 &&
        el.scrollTop > 0
      ) {
        return true;
      }
    }
    el = el.parentElement;
  }
  return false;
}

function isNearBottom(node: HTMLElement): boolean {
  const maxScroll = maxScrollOf(node);
  if (maxScroll <= 1) {
    return true;
  }
  const gap = maxScroll - node.scrollTop;
  return gap < Math.min(PIN_THRESHOLD_PX, maxScroll);
}

/** Content-space top of a timeline group, or null when it is not mounted. */
function contentTopOf(node: HTMLElement, groupKey: string): number | null {
  const element = node.querySelector(`[data-og-group-key="${cssEscapeAttribute(groupKey)}"]`);
  if (!(element instanceof HTMLElement)) {
    return null;
  }
  return element.getBoundingClientRect().top - node.getBoundingClientRect().top + node.scrollTop;
}

/** The question the reader is inside of, once its start has scrolled out of view. */
/**
 * `belowHeader`: an expanded work header is pinned to the top of the scrollport,
 * so the up arrow sits just below that strip instead of covering it.
 */
type QuestionNav = { key: string; belowHeader: boolean };

function readQuestionNav(node: HTMLElement): QuestionNav | null {
  const view = node.getBoundingClientRect();
  const prompts = [...node.querySelectorAll<HTMLElement>("[data-og-prompt]")].flatMap((prompt) => {
    const key = prompt.dataset.ogGroupKey;
    if (!key) return [];
    const bounds = prompt.getBoundingClientRect();
    return [{ key, top: bounds.top, bottom: bounds.bottom }];
  });
  const key = questionNavTarget(prompts, { top: view.top, height: view.height });
  return key ? { key, belowHeader: workHeaderPinned(node, view) } : null;
}

/** True while an expanded outer work header is stuck to the scrollport's top edge. */
function workHeaderPinned(node: HTMLElement, view: DOMRect): boolean {
  for (const header of node.querySelectorAll<HTMLElement>(
    '[data-og-work-header="outer"][data-state="open"]',
  )) {
    const box = header.getBoundingClientRect();
    if (Math.abs(box.top - view.top) <= 1 && box.bottom > view.top) return true;
  }
  return false;
}

function sameQuestionNav(a: QuestionNav | null, b: QuestionNav | null): boolean {
  return a === b || (!!a && !!b && a.key === b.key && a.belowHeader === b.belowHeader);
}

/** Escape a value for use inside a CSS attribute selector. */
function cssEscapeAttribute(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** The items to show, grouped, with a search match marked and newer pages requested. */
function useTimelineSource({
  renderInteractiveBlock,
  searchTarget,
  events,
  items,
  pause,
  renderMessageText,
  shouldRenderAuthNeeded,
  turnSummary,
  loadingNewer,
  onLoadNewer,
  presentedFailureEventIds,
  t,
  showPurchasePrompts,
  formatError,
  agentSignals,
}: {
  renderInteractiveBlock: ((block: MarkdownInteractiveBlock) => ReactNode) | undefined;
  searchTarget: TimelineSearchTarget | null | undefined;
  events: SessionEvent[] | undefined;
  items: TimelineItem[] | undefined;
  pause: TimelineLivePause | null | undefined;
  renderMessageText:
    | ((
        text: string,
        item: AgentMessageItem | UserMessageItem,
        context: { searchTarget: TimelineSearchTarget | null },
      ) => ReactNode)
    | undefined;
  shouldRenderAuthNeeded: ((item: AuthNeededItem) => boolean) | undefined;
  turnSummary:
    | Readonly<{
        rolling?: boolean;
        facets?: TurnSummaryFacetConfiguration;
        renderLiveMark?:
          | ((
              state: Readonly<{
                kind: "paused" | "waiting" | "working";
                waitingOn?: "you" | undefined;
              }>,
            ) => ReactNode)
          | undefined;
      }>
    | undefined;
  loadingNewer: boolean;
  onLoadNewer: (() => unknown) | undefined;
  presentedFailureEventIds: readonly string[] | undefined;
  t: OpenGeniText;
  showPurchasePrompts: boolean;
  formatError: (error: unknown, defaultMessage?: string | undefined) => string;
  agentSignals: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const resolvedItems = useMemo(() => {
    const builtItems = items ?? buildTimeline(t, events ?? [], { showPurchasePrompts });
    // A person who never sees the agent's work reads an automation run as
    // its line and its answer only.
    const projectedItems = agentSignals ? builtItems : automationRunOutcomesOnly(builtItems);
    if (!shouldRenderAuthNeeded) {
      return projectedItems;
    }
    return projectedItems.filter(
      (item) => item.kind !== "auth-needed" || shouldRenderAuthNeeded(item),
    );
  }, [items, events, shouldRenderAuthNeeded, agentSignals, showPurchasePrompts, t]);
  const latestAgentMessageId = useMemo(() => latestReplyId(resolvedItems), [resolvedItems]);
  const searchItem = searchTarget
    ? resolvedItems.find((item) => isTimelineSearchTarget(item, searchTarget))
    : undefined;
  const searchRevealKey =
    searchItem && searchTarget
      ? JSON.stringify([
          searchItem.id,
          searchTarget.query,
          searchTarget.occurrence ?? 0,
          searchTarget.offset ?? null,
        ])
      : null;
  const searchTargetRef = useRef(searchTarget);
  searchTargetRef.current = searchTarget;
  const renderSearchableMessageText = useMemo(
    () =>
      renderMessageText
        ? (text: string, item: AgentMessageItem | UserMessageItem) =>
            renderMessageText(text, item, {
              searchTarget: searchItem?.id === item.id ? (searchTarget ?? null) : null,
            })
        : (text: string, item: AgentMessageItem | UserMessageItem) => {
            const body = (
              <Markdown
                searchTarget={searchItem?.id === item.id ? searchTarget : null}
                softLineBreaks
                streaming={item.kind === "agent-message" && item.streaming}
                renderInteractiveBlock={
                  item.kind === "agent-message" ? renderInteractiveBlock : undefined
                }
              >
                {text}
              </Markdown>
            );
            return item.kind === "user-message" ? (
              <UserMessageBody messageId={item.id} text={text}>
                {body}
              </UserMessageBody>
            ) : (
              body
            );
          },
    [renderInteractiveBlock, renderMessageText, searchItem?.id, searchTarget],
  );
  // Event-window identity is independent of projected rows (partial messages
  // can acquire a different first-delta id when older text arrives).
  const sourceItems = events ?? items;
  const olderBoundaryKey = sourceItems?.[0]?.id;
  const newerBoundaryKey = `${events?.[0]?.sessionId ?? ""}:${olderBoundaryKey ?? ""}`;
  const newerScopeRef = useRef(newerBoundaryKey);
  newerScopeRef.current = newerBoundaryKey;
  const newerAttemptRef = useRef<{ pending: boolean } | null>(null);
  const newerRetryButtonRef = useRef<HTMLButtonElement | null>(null);
  const [newerRetryPending, setNewerRetryPending] = useState(false);
  const [newerFailure, setNewerFailure] = useState<{ key: string; message: string } | null>(null);
  useEffect(() => {
    newerScopeRef.current = newerBoundaryKey;
    newerAttemptRef.current = null;
    setNewerFailure(null);
    setNewerRetryPending(false);
    return () => {
      newerScopeRef.current = "";
      newerAttemptRef.current = null;
    };
  }, [newerBoundaryKey]);
  const requestNewer = useCallback(
    (explicitRetry = false) => {
      if (
        newerScopeRef.current !== newerBoundaryKey ||
        !onLoadNewer ||
        loadingNewer ||
        (newerAttemptRef.current && (!explicitRetry || newerAttemptRef.current.pending))
      ) {
        return;
      }
      const attempt = { pending: true };
      newerAttemptRef.current = attempt;
      if (explicitRetry) setNewerRetryPending(true);
      const isCurrent = () =>
        newerAttemptRef.current === attempt && newerScopeRef.current === newerBoundaryKey;
      // Both synchronous host errors and rejected promises belong to this
      // boundary. Retain the failed attempt so observers cannot hot-retry it.
      void Promise.resolve()
        .then(() => (isCurrent() ? onLoadNewer() : undefined))
        .then(
          () => {
            if (!isCurrent()) return;
            newerAttemptRef.current = null;
            // The successful page removes the recovery control. Return focus
            // to the reading surface without moving the reader's viewport.
            if (document.activeElement === newerRetryButtonRef.current) {
              scrollRef.current?.focus({ preventScroll: true });
            }
            setNewerFailure(null);
            setNewerRetryPending(false);
          },
          (reason: unknown) => {
            if (!isCurrent()) return;
            attempt.pending = false;
            setNewerRetryPending(false);
            setNewerFailure({
              key: newerBoundaryKey,
              message: formatError(reason),
            });
          },
        );
    },
    [onLoadNewer, loadingNewer, newerBoundaryKey, formatError],
  );
  const previousSourceIdsRef = useRef(new Set<string>());
  const previousSourceBoundaryRef = useRef<string | undefined>(undefined);
  const readingAnchorRef = useRef<TimelineAnchor | null>(null);
  const settlementRef = useRef<TimelineSettlement | null>(null);
  const settlementAnimationRef = useRef<Animation | null>(null);
  const stopSettlement = useCallback(() => {
    settlementAnimationRef.current?.cancel();
    settlementAnimationRef.current = null;
  }, []);
  const olderPageBudgetRef = useRef(0);
  const [olderDemand, setOlderDemand] = useState(0);
  const readableTurns = turnSummary?.rolling === true;
  const pauses = useTimelinePauses(events, pause, readableTurns);
  // By value: hosts may pass a fresh array on every render.
  const presentedFailureKey = presentedFailureEventIds?.join("\n") ?? "";
  const projectedGroups = useMemo(
    () =>
      groupTimeline(t, resolvedItems, {
        readableTurns,
        pauses,
        presentedFailureEventIds: presentedFailureKey ? presentedFailureKey.split("\n") : undefined,
      }),
    [resolvedItems, readableTurns, pauses, presentedFailureKey, t],
  );
  // A new timeline revision (including session/turn replacement) owns layout.
  // Never leave an old decorative transform running on its retained rows.
  useLayoutEffect(() => stopSettlement, [projectedGroups, stopSettlement]);
  const annotationSources = useMemo(() => {
    const sources = new Map<string, TimelineAnnotationSourceDescriptor>();
    for (const item of resolvedItems) {
      if (
        (item.kind === "user-message" ||
          item.kind === "agent-message" ||
          item.kind === "tool-call") &&
        item.annotationSource
      ) {
        sources.set(item.annotationSource.eventId, item.annotationSource);
      }
    }
    return sources;
  }, [resolvedItems]);

  return {
    scrollRef,
    resolvedItems,
    latestAgentMessageId,
    searchItem,
    searchRevealKey,
    searchTargetRef,
    renderSearchableMessageText,
    sourceItems,
    olderBoundaryKey,
    newerBoundaryKey,
    newerRetryButtonRef,
    newerRetryPending,
    newerFailure,
    requestNewer,
    previousSourceIdsRef,
    previousSourceBoundaryRef,
    readingAnchorRef,
    settlementRef,
    settlementAnimationRef,
    stopSettlement,
    olderPageBudgetRef,
    olderDemand,
    setOlderDemand,
    readableTurns,
    projectedGroups,
    annotationSources,
  };
}

type TimelineSource = ReturnType<typeof useTimelineSource>;

/** Where the reader is: pinned to the newest message or reading further up. */
function useReadingState({
  source,
  autoFollow,
  questionNavMinViewportHeight,
  floatingControls,
  hasNewer,
}: {
  source: TimelineSource;
  autoFollow: boolean;
  questionNavMinViewportHeight: number;
  floatingControls: boolean;
  hasNewer: boolean;
}) {
  const { scrollRef, resolvedItems, projectedGroups } = source;

  const topSentinelRef = useRef<HTMLDivElement | null>(null);
  const bottomSentinelRef = useRef<HTMLDivElement | null>(null);
  const previousBulkFirstKeyRef = useRef<string | null | undefined>(undefined);
  const [pinned, setPinned] = useState(true);
  const { groups: allGroups, release: releaseProgress } = useReadingProgress(
    projectedGroups,
    autoFollow && pinned && !hasNewer,
    scrollRef.current,
  );
  const [canSkipTipCatchup, setCanSkipTipCatchup] = useState(false);
  const canSkipTipCatchupRef = useRef(false);
  const [bulkActive, setBulkActive] = useState(true);
  // Older history prefetch is user-driven: a window shorter than the viewport
  // + rootMargin would otherwise keep the top sentinel intersecting and fetch
  // history forever while the reader sits at the tip. Arm on first scroll-up.
  const olderPrefetchArmedRef = useRef(false);
  const [olderPrefetchArmed, setOlderPrefetchArmed] = useState(false);
  // A collapsed history tail can be shorter than the viewport. In that state
  // there is no upward scroll range, so reader intent can never arm the top
  // sentinel. Request one older page per loaded window until history either
  // fills the viewport or the host reports that no older rows remain. Each
  // attempt owns the oldest loaded item boundary across BOTH the automatic
  // underfill and reader-driven sentinel paths. Live-tail appends do not
  // advance older pagination or release that exact owner.
  const olderLoadAttemptRef = useRef<OlderLoadAttempt | null>(null);
  const [underfillSettledAttempt, setUnderfillSettledAttempt] = useState<OlderLoadAttempt | null>(
    null,
  );
  const underfillRetryReadyRef = useRef(false);
  const resizeFollowRafRef = useRef<number | null>(null);
  const questionNavFrameRef = useRef<number | null>(null);
  const [questionNav, setQuestionNav] = useState<QuestionNav | null>(null);
  const questionNavMinViewportRef = useRef(questionNavMinViewportHeight);
  questionNavMinViewportRef.current = floatingControls
    ? Math.max(questionNavMinViewportHeight, FLOATING_CONTROLS_MIN_VIEWPORT_PX)
    : questionNavMinViewportHeight;
  const scheduleQuestionNavRef = useRef<() => void>(() => {});
  // Unpinned is not the same as away from the tip: selecting text or opening a
  // disclosure hands the view to the reader while they are still at the
  // bottom. Offer the jump only once there is something below them, or a newer
  // window / catch-up to skip.
  const [awayFromTip, setAwayFromTip] = useState(false);
  const jumpPillShown = autoFollow && ((!pinned && awayFromTip) || hasNewer || canSkipTipCatchup);
  const firstGroupKey = allGroups[0] ? timelineGroupKey(allGroups[0]) : null;
  // Content stays invisible until the tip is hard-parked across a short
  // post-commit settle (two rAFs). That absorbs sync late layout while hidden
  // so load/remount does not ease into the tip — live tip-follow is unchanged
  // once revealed. A flash of the window's TOP is still structurally impossible.
  // A timeline that opens with a message the person just sent here (the
  // accepted-create handoff, a prompt shown while its chat is created or
  // loaded, a send into an empty chat) has no history to settle, so it shows
  // in its first frame; loaded histories still park first.
  const opensWithOwnSend = isOwnSendItem(resolvedItems[0]);
  const [revealed, setRevealed] = useState(opensWithOwnSend);
  // Mirror `pinned` into a ref, written ONLY by applyPinned, so the
  // ResizeObserver rAF (a stable closure) reads the live value and a snap can
  // never race a just-unpinned reader across a pending React commit.
  const pinnedRef = useRef(true);
  // History windows (`hasNewer`) have a bottom that is not the live tip.
  // Pin/follow must ignore that floor — otherwise loadNewer appends yank the
  // reader to the new page bottom. LoadOlder prepends already stay put because
  // the reader is unpinned and scroll anchoring / delta correction owns place.
  const hasNewerRef = useRef(hasNewer);
  hasNewerRef.current = hasNewer;
  // Jump-to-latest pressed while a history window is showing: the pin must
  // wait for the tip window to actually land (`hasNewer` → false) — pinning
  // immediately would snap to the bottom of the CURRENT history page and
  // page-crawl forward through the gap.
  const wantPinRef = useRef(false);
  // Jump-to-start pressed: consume on the commit that swaps the window so the
  // scroll-to-top write races neither the old DOM nor the prepend correction.
  const pendingJumpToStartRef = useRef(false);
  // Identifies the newest Jump-to-start click so a settling promise callback
  // from an earlier click can never clear a re-click's pending flag.
  const jumpToStartSeqRef = useRef(0);
  // Prepend detection: the oldest loaded item's id changes exactly when older
  // history lands (including the merge-into-first-group case where the first
  // GROUP key is retained). Item ids, not group keys, are the durable signal.
  const previousFirstItemIdRef = useRef<string | null>(null);
  const previousScrollHeightRef = useRef(0);
  // Per-commit place memory for unpinned prepend restore (see layout effect).
  // Paired with max/height/client for clamp-conservation reader-intent math.
  const lastScrollTopRef = useRef(0);
  const lastMaxScrollRef = useRef(0);
  const lastScrollHeightRef = useRef(0);
  const lastClientHeightRef = useRef(0);
  /**
   * Armed by pointerdown on the scroller. Immediate geometric scroll-up unpins
   * while armed (scrollbar / touch drag). Wheel/keys unpin directly. Extension
   * jumps (Vimium) settle via scrollend while the camera is idle.
   */
  const readerIntentArmRef = useRef(false);
  /** Gesture-start geometry survives commits before the native scroll event. */
  const readerIntentStartRef = useRef<{ scrollTop: number; maxScroll: number } | null>(null);
  /**
   * Count of camera/snap scrollTop writes whose scroll echoes are not yet
   * consumed. A boolean was wrong when the browser coalesced two writes into
   * one scroll event (or fired two) — use a count, and clear to 0 on echo.
   */
  const programmaticScrollRef = useRef(0);
  /**
   * Disclosure height changes are not reader navigation. While an unpinned
   * Show more/less state is active, its clamp/native-anchor scroll echoes must
   * never geometrically re-enable bottom-follow. A later real reader navigation
   * or explicit Jump to latest releases this fence.
   */
  const disclosureKeepsUnpinnedRef = useRef(false);
  /**
   * The in-place disclosure the reader last toggled while that fence holds,
   * with its `aria-expanded` at the click. The click's own commit can land
   * before the disclosure's open state does, so "closed" is judged against
   * that receipt, never the attribute alone.
   */
  const disclosureToggleRef = useRef<{ element: Element; expandedAtClick: string | null } | null>(
    null,
  );
  /** Distance from the end measured on the DOM right before this commit. */
  const tipGapBeforeCommitRef = useRef<number | null>(null);
  /**
   * Unarmed scroll-away observed; waiting for scrollend (or rAF fallback).
   * Blocks layout tip-follow so a stream token cannot yank before leave settles.
   */
  const pendingReaderLeaveRef = useRef(false);
  /** Fallback leave check when `scrollend` is missing (one rAF, not a timer). */
  const leaveFallbackRafRef = useRef<number | null>(null);
  // Resting fold state per durable group id (see fold-memory.ts). Outlives the
  // deliberate chip remounts (activity→turn wrap, nested key flips) so a fold
  // that already settled closed — or that the reader closed — never reopens.
  const foldMemoryRef = useRef<Map<string, FoldRestingState>>(new Map());
  // Live work disclosures that are open. While open, that turn's progress
  // notes read inside the disclosure, so their copies above it fold away.
  const [openLiveFolds, setOpenLiveFolds] = useState<ReadonlySet<string>>(() => new Set());
  const openLiveFoldsRef = useRef<ReadonlySet<string>>(openLiveFolds);
  const liveNoteIdsByWorkRef = useRef<ReadonlyMap<string, readonly string[]>>(new Map());
  const liveFoldMotionRef = useRef<{ frame: number | null; finish: () => void } | null>(null);
  // The bottom-space loan currently on the scroller, by owner.
  const liveFoldReserveRef = useRef<object | null>(null);
  // writeScrollTop is declared further down; the fold reaches it through this.
  const writeScrollTopRef = useRef<(node: HTMLElement, top: number) => void>(() => {});
  // Room below the last row at the true end, read by the stable fold callback.
  const endRoomRef = useRef(END_ROOM_PX);
  endRoomRef.current = END_ROOM_PX + (floatingControls ? FLOATING_ROOM_PX : 0);

  return {
    topSentinelRef,
    bottomSentinelRef,
    previousBulkFirstKeyRef,
    pinned,
    setPinned,
    allGroups,
    releaseProgress,
    setCanSkipTipCatchup,
    canSkipTipCatchupRef,
    bulkActive,
    setBulkActive,
    olderPrefetchArmedRef,
    olderPrefetchArmed,
    setOlderPrefetchArmed,
    olderLoadAttemptRef,
    underfillSettledAttempt,
    setUnderfillSettledAttempt,
    underfillRetryReadyRef,
    resizeFollowRafRef,
    questionNavFrameRef,
    questionNav,
    setQuestionNav,
    questionNavMinViewportRef,
    scheduleQuestionNavRef,
    setAwayFromTip,
    jumpPillShown,
    firstGroupKey,
    opensWithOwnSend,
    revealed,
    setRevealed,
    pinnedRef,
    hasNewerRef,
    wantPinRef,
    pendingJumpToStartRef,
    jumpToStartSeqRef,
    previousFirstItemIdRef,
    previousScrollHeightRef,
    lastScrollTopRef,
    lastMaxScrollRef,
    lastScrollHeightRef,
    lastClientHeightRef,
    readerIntentArmRef,
    readerIntentStartRef,
    programmaticScrollRef,
    disclosureKeepsUnpinnedRef,
    disclosureToggleRef,
    tipGapBeforeCommitRef,
    pendingReaderLeaveRef,
    leaveFallbackRafRef,
    foldMemoryRef,
    openLiveFolds,
    setOpenLiveFolds,
    openLiveFoldsRef,
    liveNoteIdsByWorkRef,
    liveFoldMotionRef,
    liveFoldReserveRef,
    writeScrollTopRef,
    endRoomRef,
  };
}

type ReadingState = ReturnType<typeof useReadingState>;

/** Folding the notes and steps of a turn while it is still running. */
function useLiveFolds({
  source,
  reading,
  hasOlder,
  loadingOlder,
  onLoadOlder,
}: {
  source: TimelineSource;
  reading: ReadingState;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: OlderHistoryLoader | undefined;
}) {
  const { scrollRef, resolvedItems } = source;
  const {
    previousBulkFirstKeyRef,
    allGroups,
    setCanSkipTipCatchup,
    canSkipTipCatchupRef,
    bulkActive,
    olderLoadAttemptRef,
    underfillSettledAttempt,
    underfillRetryReadyRef,
    scheduleQuestionNavRef,
    firstGroupKey,
    lastScrollTopRef,
    foldMemoryRef,
    openLiveFolds,
    setOpenLiveFolds,
    openLiveFoldsRef,
    liveNoteIdsByWorkRef,
    liveFoldMotionRef,
    liveFoldReserveRef,
    writeScrollTopRef,
    endRoomRef,
  } = reading;

  const reportLiveFold = useCallback(
    (workId: string, open: boolean) => {
      const current = openLiveFoldsRef.current;
      if (current.has(workId) === open) return;
      const next = new Set(current);
      if (open) next.add(workId);
      else next.delete(workId);
      openLiveFoldsRef.current = next;
      liveFoldMotionRef.current?.finish();
      const scroller = scrollRef.current;
      const rows = (liveNoteIdsByWorkRef.current.get(workId) ?? []).flatMap((id) => {
        const row = scroller?.querySelector<HTMLElement>(
          `[data-og-live-note-id="${cssEscapeAttribute(id)}"]`,
        );
        return row ? [row] : [];
      });
      if (!scroller || rows.length === 0) {
        setOpenLiveFolds(next);
        return;
      }
      const header = scroller.querySelector<HTMLElement>(
        `[data-og-work-id="${cssEscapeAttribute(workId)}"] [data-og-work-header="outer"]`,
      );
      const viewTop = scroller.getBoundingClientRect().top;
      const headerTop = header?.getBoundingClientRect().top;
      if (
        !open &&
        header &&
        headerTop !== undefined &&
        (headerTop < viewTop || headerTop > viewTop + scroller.clientHeight)
      ) {
        // Closed from the row's sticky header after reading down the list: the
        // row is no longer where the reader is. Like any big collapse, land on
        // it in one step — the notes return above and the closed row rests at
        // the bottom edge — rather than animating content the reader can't see.
        setOpenLiveFolds(next);
        requestFrame(() =>
          requestFrame(() => {
            const row = header.closest<HTMLElement>("[data-og-timeline-group-anchor]");
            if (!row?.isConnected) return;
            const box = row.getBoundingClientRect();
            const top = scroller.getBoundingClientRect().top;
            const bottom = top + scroller.clientHeight;
            // + the room below the last row, as at the true end.
            if (box.bottom > bottom || box.top < top)
              writeScrollTopRef.current(
                scroller,
                scroller.scrollTop + box.bottom - bottom + endRoomRef.current,
              );
            scheduleQuestionNavRef.current();
          }),
        );
        return;
      }
      // Opening a live row near the bottom drops its one-line preview while its
      // list grows from nothing; closing shrinks the list before the notes have
      // grown back. For that moment the page is shorter than where the reader
      // is, so the browser would clamp the scroll and everything would drop.
      // This runs before that frame paints: keep the reader's position and lend
      // one screen of space at the bottom (the shortfall keeps changing through
      // the commit) until the content has grown back into it.
      const readerTop = lastScrollTopRef.current;
      const reserve = readerTop > 0.5 ? scroller.clientHeight : 0;
      const loan = {};
      if (reserve > 0) {
        liveFoldReserveRef.current = loan;
        scroller.style.paddingBottom = `calc(1.5rem + ${reserve}px)`;
        if (Math.abs(scroller.scrollTop - readerTop) > 0.5)
          writeScrollTopRef.current(scroller, readerTop);
      }
      const releaseReserve = (deadline: number) => {
        // Only this motion's loan; a newer toggle may have replaced it.
        if (reserve === 0 || liveFoldReserveRef.current !== loan) return;
        const needed =
          scroller.scrollTop + scroller.clientHeight - (scroller.scrollHeight - reserve);
        if (needed > 0.5 && performance.now() < deadline && scroller.isConnected) {
          requestFrame(() => releaseReserve(deadline));
          return;
        }
        liveFoldReserveRef.current = null;
        scroller.style.removeProperty("padding-bottom");
      };
      // The notes fold into (or out of) the work row in one short motion. The
      // row glides to where it should rest: opening, into the first note's place
      // (or the top edge, when that note was above view) so its list starts just
      // beneath; closing, down below its returning notes but never past the
      // bottom edge. When everything is in view that is exactly what happens on
      // its own; otherwise the scroll is written in the same frame as the
      // heights, so it cannot lag. Native scroll anchoring is suspended for the
      // motion; inline styles pin the current look across the state commit, end
      // exactly at the classes' resting geometry, and are then removed.
      const workRow = header?.closest<HTMLElement>("[data-og-timeline-group-anchor]") ?? null;
      const rowStart = workRow?.getBoundingClientRect().top;
      const viewBottom = viewTop + scroller.clientHeight;
      let landing =
        open && rowStart !== undefined
          ? Math.max(rows[0]!.getBoundingClientRect().top, viewTop)
          : null;
      const heights = rows.map((row) => (open ? row.offsetHeight : 0));
      const apply = (progress: number) => {
        const shown = open ? 1 - progress : progress;
        rows.forEach((note, index) => {
          // The list gap travels inside the row as padding (margin cancels it),
          // so a shrinking row never overlaps the one above it mid-motion.
          note.style.marginTop = `${-LIVE_NOTE_GAP_PX}px`;
          note.style.paddingTop = `${LIVE_NOTE_GAP_PX * shown}px`;
          note.style.height = `${(heights[index]! + LIVE_NOTE_GAP_PX) * shown}px`;
          note.style.opacity = String(shown);
        });
        if (workRow && rowStart !== undefined && landing !== null) {
          const drift =
            workRow.getBoundingClientRect().top - (rowStart + (landing - rowStart) * progress);
          if (Math.abs(drift) > 0.5)
            writeScrollTopRef.current(scroller, scroller.scrollTop + drift);
        }
      };
      for (const row of rows) {
        row.style.boxSizing = "border-box";
        row.style.overflow = "hidden";
        row.style.overflowAnchor = "none";
      }
      scroller.style.overflowAnchor = "none";
      apply(0);
      const fold: { frame: number | null; finish: () => void } = {
        frame: null,
        finish: () => {
          if (fold.frame != null) cancelFrame(fold.frame);
          for (const row of rows) {
            for (const property of [
              "height",
              "margin-top",
              "padding-top",
              "opacity",
              "overflow",
              "overflow-anchor",
              "box-sizing",
            ])
              row.style.removeProperty(property);
          }
          scroller.style.removeProperty("overflow-anchor");
          releaseReserve(performance.now() + LIVE_NOTE_RESERVE_MS);
          // The row may now be pinned to the top without any scroll: re-place
          // the up arrow (it sits below a pinned work header).
          scheduleQuestionNavRef.current();
          if (liveFoldMotionRef.current === fold) liveFoldMotionRef.current = null;
        },
      };
      liveFoldMotionRef.current = fold;
      const duration = prefersReducedMotion() ? 0 : LIVE_NOTE_FOLD_MS;
      let began: number | null = null;
      const step = (now: number) => {
        fold.frame = null;
        if (!rows.every((row) => row.isConnected)) return fold.finish();
        if (!open && began === null) {
          // Unfolding: the natural heights are known only once the folded
          // class is gone; the inline styles still hold them at zero.
          rows.forEach((note, index) => (heights[index] = note.scrollHeight));
          if (workRow && rowStart !== undefined) {
            const returning = heights.reduce((sum, height) => sum + height + LIVE_NOTE_GAP_PX, 0);
            // The closed row is its header plus one preview line (its list is
            // still collapsing now, so the row's own height is not final yet).
            const closedRow = 2 * (header?.getBoundingClientRect().height ?? 0);
            const lowest = viewBottom - closedRow - endRoomRef.current;
            landing = Math.min(rowStart + returning, Math.max(lowest, rowStart));
          }
        }
        began ??= now;
        const linear = duration === 0 ? 1 : Math.min(1, (now - began) / duration);
        apply(1 - (1 - linear) ** 3);
        if (linear < 1) fold.frame = requestFrame(step);
        else fold.finish();
      };
      fold.frame = requestFrame(step);
      setOpenLiveFolds(next);
    },
    [
      openLiveFoldsRef,
      liveFoldMotionRef,
      scrollRef,
      liveNoteIdsByWorkRef,
      setOpenLiveFolds,
      writeScrollTopRef,
      endRoomRef,
      scheduleQuestionNavRef,
      lastScrollTopRef,
      liveFoldReserveRef,
    ],
  );
  useEffect(
    () => () => {
      liveFoldMotionRef.current?.finish();
    },
    [liveFoldMotionRef],
  );
  const userMessageDisclosureMemoryRef = useRef<Map<string, boolean>>(new Map());
  const seenActivityIdsRef = useRef<Set<string>>(new Set());
  const firstItemGroupKeyRef = useRef<string | null>(null);
  const firstItemGroupOffsetTopRef = useRef<number | null>(null);
  const firstItemContentTopRef = useRef<number | null>(null);
  const firstItemId = resolvedItems[0]?.id ?? null;
  // Pagination ownership follows the oldest committed input, before host
  // filtering and grouping. A page containing only suppressed auth notices
  // still advances this receipt, while live-tail appends leave it unchanged.
  // Promise fulfillment alone does neither, so delayed prepends stay fenced.
  const underfillRetryReady = (underfillRetryReadyRef.current = !!(
    underfillSettledAttempt &&
    underfillSettledAttempt === olderLoadAttemptRef.current &&
    hasOlder &&
    onLoadOlder &&
    !loadingOlder
  ));
  // Bulk paints (the initial tail window, a prepended older window — detected
  // by the first group key changing) must not run per-row entrance animations.
  const firstKeyChangedForBulk =
    previousBulkFirstKeyRef.current !== undefined &&
    previousBulkFirstKeyRef.current !== firstGroupKey;
  const bulkRender = allGroups.length > 0 && (bulkActive || firstKeyChangedForBulk);
  const groups = useStableTimelineGroupKeys(allGroups, !bulkRender, foldMemoryRef.current);
  // Each live progress note → whether its turn's work disclosure is open.
  const [liveNoteFolds, liveNoteIdsByWork] = useMemo(() => {
    const folds = new Map<string, boolean>();
    const byWork = new Map<string, readonly string[]>();
    for (const { group } of groups) {
      if (group.kind !== "activity" || !group.work?.liveNoteIds) continue;
      byWork.set(group.id, group.work.liveNoteIds);
      for (const id of group.work.liveNoteIds) folds.set(id, openLiveFolds.has(group.id));
    }
    return [folds, byWork] as const;
  }, [groups, openLiveFolds]);
  useLayoutEffect(() => {
    liveNoteIdsByWorkRef.current = liveNoteIdsByWork;
  }, [liveNoteIdsByWork, liveNoteIdsByWorkRef]);
  const turnsWithOutput = useMemo(() => timelineTurnsWithOutput(resolvedItems), [resolvedItems]);
  const skillTitles = useMemo(() => knownSkillTitles(resolvedItems), [resolvedItems]);
  // By value, so a new timeline with the same unloaded turns re-renders no rows.
  const unloadedStepTurnsKey = useMemo(
    () => [...timelineTurnsWithUnloadedSteps(resolvedItems)].join("\n"),
    [resolvedItems],
  );
  const unloadedStepTurns = useMemo(
    () => new Set(unloadedStepTurnsKey ? unloadedStepTurnsKey.split("\n") : []),
    [unloadedStepTurnsKey],
  );

  const applyCanSkipTipCatchup = useCallback(
    (value: boolean) => {
      if (canSkipTipCatchupRef.current !== value) {
        canSkipTipCatchupRef.current = value;
        setCanSkipTipCatchup(value);
      }
    },
    [canSkipTipCatchupRef, setCanSkipTipCatchup],
  );

  return {
    reportLiveFold,
    userMessageDisclosureMemoryRef,
    seenActivityIdsRef,
    firstItemGroupKeyRef,
    firstItemGroupOffsetTopRef,
    firstItemContentTopRef,
    firstItemId,
    underfillRetryReady,
    bulkRender,
    groups,
    liveNoteFolds,
    turnsWithOutput,
    skillTitles,
    unloadedStepTurns,
    applyCanSkipTipCatchup,
  };
}

type LiveFolds = ReturnType<typeof useLiveFolds>;

/** Pinning to the newest message, and letting go when the reader scrolls away. */
function useTimelinePin({
  source,
  reading,
  folds,
  autoFollow,
}: {
  source: TimelineSource;
  reading: ReadingState;
  folds: LiveFolds;
  autoFollow: boolean;
}) {
  const { scrollRef, stopSettlement, olderPageBudgetRef, setOlderDemand, readableTurns } = source;
  const {
    setPinned,
    olderPrefetchArmedRef,
    setOlderPrefetchArmed,
    olderLoadAttemptRef,
    revealed,
    pinnedRef,
    hasNewerRef,
    wantPinRef,
    lastScrollTopRef,
    lastMaxScrollRef,
    lastScrollHeightRef,
    lastClientHeightRef,
    readerIntentArmRef,
    readerIntentStartRef,
    programmaticScrollRef,
    disclosureKeepsUnpinnedRef,
    disclosureToggleRef,
    pendingReaderLeaveRef,
    leaveFallbackRafRef,
    writeScrollTopRef,
  } = reading;
  const { applyCanSkipTipCatchup } = folds;

  // The ONLY writer of the pinned flag. Ref and state move together, so
  // behavior (refs read by rAF callbacks) and rendering (the anchor class,
  // the Jump-to-latest button) can never desync.
  const applyPinned = useCallback(
    (value: boolean) => {
      if (pinnedRef.current !== value) {
        pinnedRef.current = value;
        setPinned(value);
      }
      if (!value) {
        applyCanSkipTipCatchup(false);
      }
    },
    [applyCanSkipTipCatchup, pinnedRef, setPinned],
  );

  const rearmOlderPrefetchAfterLeavingTop = useCallback(
    (node: HTMLElement) => {
      if (node.scrollTop > OLDER_PREFETCH_MARGIN_PX) {
        const state = olderLoadAttemptRef.current?.[1];
        if (state === 2 || state === 3) {
          olderLoadAttemptRef.current = null;
        }
      }
    },
    [olderLoadAttemptRef],
  );

  const revealedRef = useRef(revealed);
  revealedRef.current = revealed;

  // Pure tip-follow camera. Pin intent uses clamp conservation, not timers.
  const followRef = useRef<TipFollowState>(createTipFollowState());
  const followFrameRef = useRef<number | null>(null);
  const contentShrinkBaselineRef = useRef<TipFollowContentShrinkBaseline | null>(null);

  const syncScrollBaseline = useCallback(
    (node: HTMLElement) => {
      lastScrollTopRef.current = node.scrollTop;
      lastMaxScrollRef.current = maxScrollOf(node);
      lastScrollHeightRef.current = node.scrollHeight;
      lastClientHeightRef.current = node.clientHeight;
    },
    [lastScrollTopRef, lastMaxScrollRef, lastScrollHeightRef, lastClientHeightRef],
  );

  const writeScrollTop = useCallback(
    (node: HTMLElement, top: number) => {
      const next = Math.max(0, top);
      const before = node.scrollTop;
      if (before === next) {
        return;
      }
      // Unpinned camera/anchor writes invalidate return intent. A pinned
      // pointer gesture still needs its cumulative leave budget across writes.
      if (!pinnedRef.current || !readerIntentArmRef.current) readerIntentStartRef.current = null;
      programmaticScrollRef.current += 1;
      node.scrollTop = next;
      if (node.scrollTop === before) {
        // The engine floored a sub-device-pixel write to a no-op: no scroll echo
        // will ever fire. Counting it would leak the echo count and silently eat
        // a later REAL reader scroll as programmatic.
        programmaticScrollRef.current -= 1;
      }
    },
    [pinnedRef, readerIntentArmRef, readerIntentStartRef, programmaticScrollRef],
  );
  writeScrollTopRef.current = writeScrollTop;

  const cancelLeaveFallback = useCallback(() => {
    if (leaveFallbackRafRef.current != null) {
      cancelFrame(leaveFallbackRafRef.current);
      leaveFallbackRafRef.current = null;
    }
  }, [leaveFallbackRafRef]);

  const clearPendingReaderLeave = useCallback(() => {
    pendingReaderLeaveRef.current = false;
    cancelLeaveFallback();
  }, [cancelLeaveFallback, pendingReaderLeaveRef]);

  const clearReaderIntent = useCallback(() => {
    readerIntentArmRef.current = false;
    readerIntentStartRef.current = null;
  }, [readerIntentArmRef, readerIntentStartRef]);

  const stopFollow = useCallback(() => {
    contentShrinkBaselineRef.current = null;
    followRef.current = tipFollowCancel(followRef.current);
    if (followFrameRef.current != null) {
      cancelFrame(followFrameRef.current);
      followFrameRef.current = null;
    }
  }, []);

  /** Reader left the tip — wheel, keyboard, pointer-armed scroll-up, or scrollend. */
  const releasePinFromReader = useCallback(() => {
    if (!autoFollow || !pinnedRef.current || hasNewerRef.current) {
      return;
    }
    clearReaderIntent();
    clearPendingReaderLeave();
    stopFollow();
    applyPinned(false);
    if (wantPinRef.current) {
      wantPinRef.current = false;
    }
    if (!olderPrefetchArmedRef.current) {
      olderPrefetchArmedRef.current = true;
      setOlderPrefetchArmed(true);
    }
  }, [
    autoFollow,
    applyPinned,
    clearPendingReaderLeave,
    clearReaderIntent,
    stopFollow,
    pinnedRef,
    hasNewerRef,
    wantPinRef,
    olderPrefetchArmedRef,
    setOlderPrefetchArmed,
  ]);

  useEffect(() => {
    if (!readableTurns) return;
    const node = scrollRef.current;
    if (!node) return;
    const onSelection = () => {
      const selection = node.ownerDocument.getSelection();
      if (
        selection &&
        !selection.isCollapsed &&
        node.contains(selection.anchorNode) &&
        node.contains(selection.focusNode)
      ) {
        stopSettlement();
        releasePinFromReader();
        disclosureKeepsUnpinnedRef.current = true;
        disclosureToggleRef.current = null;
      }
    };
    node.ownerDocument.addEventListener("selectionchange", onSelection);
    return () => node.ownerDocument.removeEventListener("selectionchange", onSelection);
  }, [
    readableTurns,
    releasePinFromReader,
    stopSettlement,
    scrollRef,
    disclosureKeepsUnpinnedRef,
    disclosureToggleRef,
  ]);

  /**
   * Settled away from the tip while the camera is idle — Vimium / unfocused
   * PageUp. Folds are recovered by layout tip-follow before this fires at tip.
   */
  const releasePinAfterScrollSettled = useCallback(
    (node: HTMLElement) => {
      if (!autoFollow || !pinnedRef.current || hasNewerRef.current) {
        return;
      }
      if (programmaticScrollRef.current > 0) {
        return;
      }
      if (followRef.current.running || followFrameRef.current != null) {
        return;
      }
      if (isNearBottom(node) || maxScrollOf(node) <= 1) {
        clearPendingReaderLeave();
        return;
      }
      releasePinFromReader();
      rearmOlderPrefetchAfterLeavingTop(node);
    },
    [
      autoFollow,
      clearPendingReaderLeave,
      rearmOlderPrefetchAfterLeavingTop,
      releasePinFromReader,
      pinnedRef,
      hasNewerRef,
      programmaticScrollRef,
    ],
  );

  const scheduleLeaveFallback = useCallback(() => {
    // Prefer scrollend when the engine supports it.
    if (supportsScrollEndEvent()) {
      return;
    }
    cancelLeaveFallback();
    leaveFallbackRafRef.current = requestFrame(() => {
      leaveFallbackRafRef.current = null;
      const current = scrollRef.current;
      if (current) {
        releasePinAfterScrollSettled(current);
      }
    });
  }, [cancelLeaveFallback, releasePinAfterScrollSettled, leaveFallbackRafRef, scrollRef]);

  const requestEarlierFromReader = () => {
    // Upward navigation replaces any earlier downward gesture, even when
    // already unpinned and the engine never delivered scrollend.
    clearReaderIntent();
    releasePinFromReader();
    wantPinRef.current = false;
    // A stationary upward gesture is still demand. Successful short/folded
    // pages may never create enough range to leave the prefetch band.
    olderPageBudgetRef.current = 8;
    if (olderLoadAttemptRef.current?.[1] === 2) {
      olderLoadAttemptRef.current = null;
      setOlderDemand((value) => value + 1);
    }
  };
  const touchPositionRef = useRef<{ x: number; y: number } | null>(null);

  return {
    applyPinned,
    rearmOlderPrefetchAfterLeavingTop,
    revealedRef,
    followRef,
    followFrameRef,
    contentShrinkBaselineRef,
    syncScrollBaseline,
    writeScrollTop,
    cancelLeaveFallback,
    clearPendingReaderLeave,
    clearReaderIntent,
    stopFollow,
    releasePinFromReader,
    releasePinAfterScrollSettled,
    scheduleLeaveFallback,
    requestEarlierFromReader,
    touchPositionRef,
  };
}

type TimelinePin = ReturnType<typeof useTimelinePin>;

/** Wheel, touch and keys, and opening a long message without losing the place. */
function useReaderInput({
  source,
  reading,
  folds,
  pin,
  userMessageDisclosureLabels,
  searchTarget,
  renderMessageActions,
  onOpenSession,
  onMemoryClick,
  onReconnect,
  renderAuthNeeded,
  resolveProviderLogo,
  toolRegistry,
  loadRetainedScreenshot,
  loadRetainedArtifact,
  loadVideoArtifactPlayback,
  genieLoading,
  turnSummary,
  autoFollow,
}: {
  source: TimelineSource;
  reading: ReadingState;
  folds: LiveFolds;
  pin: TimelinePin;
  userMessageDisclosureLabels: UserMessageDisclosureLabels | undefined;
  searchTarget: TimelineSearchTarget | null | undefined;
  renderMessageActions: ((item: AgentMessageItem | UserMessageItem) => ReactNode) | undefined;
  onOpenSession: ((sessionId: string) => void) | undefined;
  onMemoryClick: ((memoryId: string) => void) | undefined;
  onReconnect: AuthNeededRecoveryHandler | undefined;
  renderAuthNeeded: ((item: AuthNeededItem) => ReactNode) | undefined;
  resolveProviderLogo: ((providerDomain: string) => string | null | undefined) | undefined;
  toolRegistry: ToolRegistry;
  loadRetainedScreenshot: RetainedScreenshotLoader | undefined;
  loadRetainedArtifact: RetainedArtifactLoader | undefined;
  loadVideoArtifactPlayback: VideoArtifactPlaybackLoader | undefined;
  genieLoading: GenieLoadingOptions | undefined;
  turnSummary:
    | Readonly<{
        rolling?: boolean;
        facets?: TurnSummaryFacetConfiguration;
        renderLiveMark?:
          | ((
              state: Readonly<{
                kind: "paused" | "waiting" | "working";
                waitingOn?: "you" | undefined;
              }>,
            ) => ReactNode)
          | undefined;
      }>
    | undefined;
  autoFollow: boolean;
}) {
  const { scrollRef, resolvedItems, searchItem, renderSearchableMessageText, stopSettlement } =
    source;
  const {
    setRevealed,
    pinnedRef,
    hasNewerRef,
    readerIntentArmRef,
    readerIntentStartRef,
    programmaticScrollRef,
    disclosureKeepsUnpinnedRef,
  } = reading;
  const { userMessageDisclosureMemoryRef, applyCanSkipTipCatchup } = folds;
  const {
    applyPinned,
    followRef,
    syncScrollBaseline,
    writeScrollTop,
    cancelLeaveFallback,
    clearReaderIntent,
    stopFollow,
    requestEarlierFromReader,
  } = pin;

  const onWheel = (event: {
    deltaY: number;
    deltaX: number;
    target: EventTarget | null;
    currentTarget: EventTarget | null;
  }) => {
    // Nested overflow (code / notice pre) or mostly-horizontal pan: not
    // timeline reader intent. A real timeline wheel in either direction
    // releases the disclosure fence; downward movement may then re-pin
    // naturally when it reaches the bottom.
    if (!eventFromScrollerDom(event)) {
      return;
    }
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) {
      return;
    }
    if (wheelConsumedByNestedScrollable(event)) {
      return;
    }
    stopSettlement();
    disclosureKeepsUnpinnedRef.current = false;
    programmaticScrollRef.current = 0;
    if (event.deltaY >= 0) {
      const node = scrollRef.current;
      readerIntentStartRef.current = node
        ? { scrollTop: node.scrollTop, maxScroll: maxScrollOf(node) }
        : null;
      return;
    }
    requestEarlierFromReader();
  };

  /** Touch / stylus / mouse drag on the scroller — explicit leave (not layout). */
  const onPointerDown = (event: {
    button: number;
    pointerType: string;
    target: EventTarget | null;
    currentTarget: EventTarget | null;
  }) => {
    // Primary button / touch / pen only. Ignore right-click etc.
    if ((event.button && event.pointerType === "mouse") || !eventFromScrollerDom(event)) {
      return;
    }
    stopSettlement();
    // Clicks on chips/buttons/links must not arm — their settle collapse
    // also drops scrollTop and would false-unpin. Drag on prose/scroller may.
    if (
      event.target instanceof Element &&
      event.target.closest("button, a, input, textarea, select, [role='button']")
    ) {
      return;
    }
    disclosureKeepsUnpinnedRef.current = false;
    programmaticScrollRef.current = 0;
    const node =
      event.currentTarget instanceof HTMLElement ? event.currentTarget : scrollRef.current;
    readerIntentArmRef.current = true;
    readerIntentStartRef.current = node
      ? { scrollTop: node.scrollTop, maxScroll: maxScrollOf(node) }
      : null;
  };

  const onKeyDown = (event: {
    key: string;
    target: EventTarget | null;
    currentTarget: EventTarget | null;
  }) => {
    if (!eventFromScrollerDom(event)) {
      return;
    }
    if (
      event.key === "ArrowUp" ||
      event.key === "ArrowDown" ||
      event.key === "PageUp" ||
      event.key === "PageDown" ||
      event.key === "Home" ||
      event.key === "End"
    ) {
      stopSettlement();
      disclosureKeepsUnpinnedRef.current = false;
      // Reader navigation supersedes a pending camera/anchor scroll echo,
      // including downward keys that do not explicitly release the pin.
      programmaticScrollRef.current = 0;
      const node = scrollRef.current;
      readerIntentStartRef.current = node
        ? { scrollTop: node.scrollTop, maxScroll: maxScrollOf(node) }
        : null;
    }
    if (event.key !== "ArrowUp" && event.key !== "PageUp" && event.key !== "Home") {
      return;
    }
    requestEarlierFromReader();
  };

  const snapToBottom = useCallback(
    (node: HTMLElement) => {
      clearReaderIntent();
      stopFollow();
      cancelLeaveFallback();
      writeScrollTop(node, Math.max(0, node.scrollHeight - node.clientHeight));
      syncScrollBaseline(node);
      followRef.current = {
        ...followRef.current,
        lastHeight: node.scrollHeight,
        lastClientHeight: node.clientHeight,
        cameraTop: null,
      };
      applyCanSkipTipCatchup(false);
    },
    [
      applyCanSkipTipCatchup,
      cancelLeaveFallback,
      clearReaderIntent,
      stopFollow,
      syncScrollBaseline,
      writeScrollTop,
      followRef,
    ],
  );

  const beginUserMessageDisclosureChange = useCallback(
    (messageBody: HTMLElement, disclosureControl: HTMLElement) => {
      const node = scrollRef.current;
      if (!node || !node.contains(messageBody)) {
        return null;
      }
      const keepBottom = autoFollow && pinnedRef.current && !hasNewerRef.current;
      if (keepBottom) {
        return () => {
          const current = scrollRef.current;
          if (current) {
            snapToBottom(current);
          }
        };
      }

      disclosureKeepsUnpinnedRef.current = true;

      const scrollerRect = node.getBoundingClientRect();
      const group = messageBody.closest<HTMLElement>("[data-og-timeline-group-anchor]");
      const groupRect = group?.getBoundingClientRect();
      // Expanding from a visible message top keeps the beginning in place.
      // Collapsing after reading deep in the message keeps the disclosure
      // control in place because the message top is already above the viewport.
      const anchor =
        group &&
        groupRect &&
        groupRect.top >= scrollerRect.top - 1 &&
        groupRect.top < scrollerRect.bottom
          ? group
          : disclosureControl;
      const beforeTop = anchor.getBoundingClientRect().top - scrollerRect.top;

      return () => {
        const current = scrollRef.current;
        if (!current || !current.contains(anchor)) {
          return;
        }
        const currentScrollerTop = current.getBoundingClientRect().top;
        const afterTop = anchor.getBoundingClientRect().top - currentScrollerTop;
        const delta = afterTop - beforeTop;
        if (Math.abs(delta) > 0.5) {
          writeScrollTop(current, current.scrollTop + delta);
        }
        applyPinned(false);
        syncScrollBaseline(current);
      };
    },
    [
      applyPinned,
      autoFollow,
      snapToBottom,
      syncScrollBaseline,
      writeScrollTop,
      scrollRef,
      pinnedRef,
      hasNewerRef,
      disclosureKeepsUnpinnedRef,
    ],
  );

  const userMessageDisclosureContext = useMemo<UserMessageDisclosureContextValue>(
    () => ({
      expandedByMessageId: userMessageDisclosureMemoryRef.current,
      beginChange: beginUserMessageDisclosureChange,
      labels: {
        showMore: userMessageDisclosureLabels?.showMore,
        showLess: userMessageDisclosureLabels?.showLess,
      },
    }),
    [
      beginUserMessageDisclosureChange,
      userMessageDisclosureLabels?.showMore,
      userMessageDisclosureLabels?.showLess,
      userMessageDisclosureMemoryRef,
    ],
  );
  const timelineGroupEntryContext = useMemo<TimelineGroupEntryContext>(
    () => ({
      userMessageDisclosureContext,
      behavior: {
        renderMessageActions,
        renderMessageText: renderSearchableMessageText,
        onOpenSession,
        onMemoryClick,
        onReconnect,
        renderAuthNeeded,
        resolveProviderLogo,
        toolRegistry,
        loadRetainedScreenshot,
        loadRetainedArtifact,
        loadVideoArtifactPlayback,
        genieLoading,
        turnSummary,
      },
    }),
    [
      loadRetainedArtifact,
      loadRetainedScreenshot,
      loadVideoArtifactPlayback,
      onMemoryClick,
      onOpenSession,
      onReconnect,
      renderAuthNeeded,
      renderMessageActions,
      renderSearchableMessageText,
      resolveProviderLogo,
      toolRegistry,
      genieLoading,
      turnSummary,
      userMessageDisclosureContext,
    ],
  );

  const releaseSearchPin = useCallback(() => {
    applyPinned(false);
    stopFollow();
    setRevealed(true);
  }, [applyPinned, stopFollow, setRevealed]);
  useTimelineSearchNavigation(
    scrollRef,
    searchItem?.id,
    searchTarget,
    releaseSearchPin,
    resolvedItems,
  );

  return { onWheel, onPointerDown, onKeyDown, snapToBottom, timelineGroupEntryContext };
}

type ReaderInput = ReturnType<typeof useReaderInput>;

/** Following new messages down, and returning to the newest one. */
function useTimelineFollow({
  source,
  reading,
  folds,
  pin,
  input,
  focusSequence,
  autoFollow,
  followOwnSend,
  hasOlder,
  loadingOlder,
  onLoadOlder,
  hasNewer,
  onJumpToLatest,
}: {
  source: TimelineSource;
  reading: ReadingState;
  folds: LiveFolds;
  pin: TimelinePin;
  input: ReaderInput;
  focusSequence: number | null | undefined;
  autoFollow: boolean;
  followOwnSend: boolean;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: OlderHistoryLoader | undefined;
  hasNewer: boolean;
  onJumpToLatest: (() => void | Promise<void>) | undefined;
}) {
  const { scrollRef, resolvedItems, olderBoundaryKey, readableTurns } = source;
  const {
    olderLoadAttemptRef,
    setUnderfillSettledAttempt,
    questionNavFrameRef,
    setQuestionNav,
    questionNavMinViewportRef,
    scheduleQuestionNavRef,
    setRevealed,
    pinnedRef,
    hasNewerRef,
    wantPinRef,
    lastScrollTopRef,
    lastScrollHeightRef,
    disclosureKeepsUnpinnedRef,
    pendingReaderLeaveRef,
  } = reading;
  const { groups, applyCanSkipTipCatchup } = folds;
  const {
    applyPinned,
    revealedRef,
    followRef,
    followFrameRef,
    contentShrinkBaselineRef,
    syncScrollBaseline,
    writeScrollTop,
    cancelLeaveFallback,
    stopFollow,
    releasePinFromReader,
  } = pin;
  const { snapToBottom } = input;

  const requestOlderIfUnderfilled = useCallback(
    (node: HTMLElement, retry?: OlderLoadAttempt) => {
      let currentAttempt = olderLoadAttemptRef.current;
      if (retry && (currentAttempt !== retry || retry[0] !== olderBoundaryKey)) {
        // AnimatePresence may retain the exiting button briefly. Its stale
        // handler cannot replace a newer exact owner.
        return;
      }
      const underfilled = maxScrollOf(node) <= 1;
      if (!retry && underfilled && currentAttempt?.[1] === 3) {
        // A receipted prefetch already declined or failed while the viewport
        // was still scrollable. Collapse may later remove the scroll range;
        // promote that exact owner to Retry without issuing another request.
        currentAttempt[1] = 0;
        setUnderfillSettledAttempt(currentAttempt);
        return;
      }
      if (!retry && underfilled && currentAttempt?.[1] === 2) {
        // A settled ordinary prefetch owns only this visit to the top band.
        // If its resulting window cannot scroll, yield to automatic underfill
        // so the reader is not stranded behind a cooldown they cannot exit.
        currentAttempt = olderLoadAttemptRef.current = null;
      }
      // clientHeight=0 is pre-layout/headless, not evidence that the rendered
      // history underfills a real viewport.
      if (
        node.clientHeight <= 1 ||
        (!retry && !underfilled) ||
        !hasOlder ||
        loadingOlder ||
        !onLoadOlder ||
        (currentAttempt && !retry)
      ) {
        return;
      }
      const attempt: OlderLoadAttempt = (olderLoadAttemptRef.current = [olderBoundaryKey]);
      setUnderfillSettledAttempt(null);
      // Every underfill request owns the ordinary sentinel too, even if reader
      // intent had not armed it yet when this short-window request began.
      const noProgress = () => {
        if (scrollRef.current && olderLoadAttemptRef.current === attempt) {
          setUnderfillSettledAttempt(attempt);
        }
      };
      // Legacy fire-and-forget callbacks keep the one-shot behavior. Hosts
      // that return the real promise opt into safe rejection/no-progress retry;
      // exact `false` is the first-party request-not-accepted receipt.
      // All other fulfillment retains this exact owner until its prepend
      // boundary commits; promise settlement alone cannot prove progress.
      invokeOlderLoad(onLoadOlder, noProgress, attempt, !retry);
    },
    [
      hasOlder,
      loadingOlder,
      olderBoundaryKey,
      onLoadOlder,
      olderLoadAttemptRef,
      setUnderfillSettledAttempt,
      scrollRef,
    ],
  );
  const scheduleQuestionNav = useCallback(() => {
    if (!readableTurns || questionNavFrameRef.current != null) {
      return;
    }
    questionNavFrameRef.current = requestFrame(() => {
      questionNavFrameRef.current = null;
      const node = scrollRef.current;
      // A short viewport (a narrow embed above a decision card) has no room
      // for a floating pill that would cover the very rows being read.
      // clientHeight <= 1 is pre-layout/headless, not a short viewport.
      const roomy =
        node !== null &&
        (node.clientHeight <= 1 || node.clientHeight >= questionNavMinViewportRef.current);
      const next = node && roomy ? readQuestionNav(node) : null;
      setQuestionNav((current) => (sameQuestionNav(current, next) ? current : next));
    });
  }, [readableTurns, questionNavFrameRef, scrollRef, questionNavMinViewportRef, setQuestionNav]);
  scheduleQuestionNavRef.current = scheduleQuestionNav;
  useEffect(
    () => () => {
      if (questionNavFrameRef.current != null) {
        cancelFrame(questionNavFrameRef.current);
        questionNavFrameRef.current = null;
      }
    },
    [questionNavFrameRef],
  );
  const jumpToQuestion = (key: string) => {
    const node = scrollRef.current;
    const top = node ? contentTopOf(node, key) : null;
    if (!node || top === null) {
      return;
    }
    // Explicit reader navigation: leave the tip and park the question on top.
    releasePinFromReader();
    wantPinRef.current = false;
    disclosureKeepsUnpinnedRef.current = false;
    writeScrollTop(node, Math.max(0, top - QUESTION_NAV_MARGIN_PX));
    // Hand keyboard/accessibility focus to the actual destination. This also
    // gives native scroll anchoring the new question rather than an old work
    // row when the bounded context subsequently gains a later history page.
    node
      .querySelector<HTMLElement>(`[data-og-group-key="${cssEscapeAttribute(key)}"]`)
      ?.focus({ preventScroll: true });
    syncScrollBaseline(node);
    scheduleQuestionNav();
  };

  // Land once on the moment an inbox item or a notification points at.
  // Deliberately dependency-free: it retries after every commit until the
  // target row is laid out, and the ref guard makes the state update run once
  // per focus sequence, so it cannot chain renders.
  const focusedSequenceRef = useRef<number | null>(null);
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- retries each commit; ref-guarded to run once
  useLayoutEffect(() => {
    if (!focusSequence || focusedSequenceRef.current === focusSequence) return;
    const index = timelineGroupIndexAtSequence(
      groups.map((entry) => entry.group),
      focusSequence,
    );
    const key = index >= 0 ? groups[index]?.key : undefined;
    const node = scrollRef.current;
    if (!key || !node || contentTopOf(node, key) === null) return;
    focusedSequenceRef.current = focusSequence;
    setRevealed(true);
    jumpToQuestion(key);
  });

  const driveFollowRef = useRef<(node: HTMLElement, now?: number) => void>(
    requestOlderIfUnderfilled as (node: HTMLElement, now?: number) => void,
  );
  const driveFollow = useCallback(
    (node: HTMLElement, nowMs?: number) => {
      if (!pinnedRef.current || hasNewerRef.current) {
        stopFollow();
        return;
      }
      // Reader/extension leave in flight — do not yank back before scrollend.
      if (pendingReaderLeaveRef.current) {
        stopFollow();
        return;
      }
      cancelLeaveFallback();
      // Prefer the rAF timestamp so ease integrates against vsync (and tests
      // can advance a synthetic clock via requestAnimationFrame callbacks).
      const now =
        typeof nowMs === "number"
          ? nowMs
          : typeof performance !== "undefined"
            ? performance.now()
            : Date.now();
      let previousHeight = followRef.current.lastHeight;
      const previousObservedHeight = lastScrollHeightRef.current;
      if (
        contentShrinkBaselineRef.current &&
        previousObservedHeight > 0 &&
        node.scrollHeight > previousObservedHeight
      ) {
        // A reversal ends the collapse sequence. If it remains below the held
        // baseline, adopt the recovered height; if it grew beyond the baseline,
        // leave that baseline for tipFollowStep to observe as real growth.
        contentShrinkBaselineRef.current = null;
        if (node.scrollHeight < previousHeight) {
          followRef.current = {
            ...followRef.current,
            lastHeight: node.scrollHeight,
            cameraTop: null,
          };
          previousHeight = node.scrollHeight;
        }
      }
      const shrinkObservation = tipFollowObserveContentShrink(
        contentShrinkBaselineRef.current,
        previousHeight,
        lastScrollTopRef.current,
        node.scrollHeight,
        node.clientHeight,
      );
      contentShrinkBaselineRef.current = shrinkObservation.baseline;
      // Settle-collapse: compensate Δh from the pre-shrink baseline (browser
      // may already have clamped — don't double-subtract). Keep the follow rAF
      // alive so when collapse ends (or stream resumes) we ease instead of a
      // hard stop → flick. Do NOT tip-ease on the same frame as a real shrink
      // (that fight was the top-of-viewport flicker).
      if (shrinkObservation.compensatedScrollTop !== null) {
        let nextTop = shrinkObservation.compensatedScrollTop;
        // A chrome/composer dock can land on the same frame as a settle-fold
        // (the "turn blocked" moment). Compensate BOTH in one write — adopting
        // the shrunk clientHeight below without gluing left the chrome height
        // behind as cold tip debt.
        const previousClient = followRef.current.lastClientHeight;
        if (previousClient > 0 && node.clientHeight < previousClient - TIP_FOLLOW_SHRINK_EPS_PX) {
          nextTop = tipFollowCompensateViewportShrink(
            nextTop,
            previousClient,
            node.clientHeight,
            node.scrollHeight,
          );
        }
        writeScrollTop(node, nextTop);
        syncScrollBaseline(node);
        followRef.current = {
          ...followRef.current,
          lastHeight: node.scrollHeight,
          lastClientHeight: node.clientHeight,
          running: true,
          lastTs: now,
          // A direct glue write re-based the camera — drop any stale fraction.
          cameraTop: null,
        };
        if (followFrameRef.current == null) {
          followFrameRef.current = requestFrame((frameNow) => {
            followFrameRef.current = null;
            const current = scrollRef.current;
            if (current) {
              driveFollowRef.current(current, frameNow);
            }
          });
        }
        return;
      }
      const result = tipFollowStep(followRef.current, {
        scrollTop: node.scrollTop,
        scrollHeight: node.scrollHeight,
        clientHeight: node.clientHeight,
        now,
        pinned: true,
        reducedMotion: prefersReducedMotion(),
        revealed: revealedRef.current,
      });
      followRef.current = result.state;
      writeScrollTop(node, result.scrollTop);
      syncScrollBaseline(node);
      applyCanSkipTipCatchup(
        result.state.running &&
          maxScrollOf(node) - node.scrollTop >= JUMP_TO_LATEST_CATCHUP_DEBT_PX,
      );
      if (result.state.running) {
        cancelLeaveFallback();
        if (followFrameRef.current == null) {
          followFrameRef.current = requestFrame((frameNow) => {
            followFrameRef.current = null;
            const current = scrollRef.current;
            if (current) {
              driveFollowRef.current(current, frameNow);
            }
          });
        }
      } else if (followFrameRef.current != null) {
        cancelFrame(followFrameRef.current);
        followFrameRef.current = null;
      }
    },
    [
      applyCanSkipTipCatchup,
      cancelLeaveFallback,
      stopFollow,
      syncScrollBaseline,
      writeScrollTop,
      pinnedRef,
      hasNewerRef,
      pendingReaderLeaveRef,
      followRef,
      lastScrollHeightRef,
      contentShrinkBaselineRef,
      lastScrollTopRef,
      followFrameRef,
      scrollRef,
      revealedRef,
    ],
  );
  driveFollowRef.current = driveFollow;

  useEffect(() => stopFollow, [stopFollow]);
  useEffect(() => () => cancelLeaveFallback(), [cancelLeaveFallback]);

  // Back to the live tip and following it: the Jump to latest pill, and the
  // viewer's own new message.
  const returnToTip = useCallback(() => {
    // Returning to the tip explicitly releases reader-owned
    // prose. Clear only this timeline's selection before the
    // synchronous ownership check on the next commit.
    const viewport = scrollRef.current;
    const selection = viewport?.ownerDocument.getSelection();
    if (
      selection &&
      !selection.isCollapsed &&
      (viewport?.contains(selection.anchorNode) || viewport?.contains(selection.focusNode))
    )
      selection.removeAllRanges();
    disclosureKeepsUnpinnedRef.current = false;
    if (hasNewer) {
      // Do not pin against the current history page — its bottom
      // is not the tip. The pin + snap run when the tip window
      // actually lands (`hasNewer` flips false).
      wantPinRef.current = true;
      const node = scrollRef.current;
      if (onJumpToLatest) {
        void Promise.resolve(onJumpToLatest()).then(
          () => {
            // Covers a host that flipped hasNewer before
            // resolving; otherwise the tip-window commit
            // consumes the flag.
            const current = scrollRef.current;
            if (current && wantPinRef.current && !hasNewerRef.current) {
              wantPinRef.current = false;
              applyPinned(true);
              snapToBottom(current);
            }
          },
          () => {
            // The tip reload failed (ordinary network error):
            // an armed latch would fire a surprise snap when
            // the reader later pages to the tip themselves.
            wantPinRef.current = false;
          },
        );
      } else if (node) {
        // No tip reload available: jump within the in-memory
        // window so the newer sentinel can page forward; the
        // latch pins if the tip window eventually lands.
        snapToBottom(node);
      }
      return;
    }
    const node = scrollRef.current;
    if (node) {
      applyPinned(true);
      snapToBottom(node);
    }
  }, [
    applyPinned,
    hasNewer,
    onJumpToLatest,
    snapToBottom,
    scrollRef,
    disclosureKeepsUnpinnedRef,
    wantPinRef,
    hasNewerRef,
  ]);

  // When the host opts in (the default), a new local send takes the reader back
  // to the live conversation. Track the keys even when disabled so changing the
  // setting does not replay old sends. A send already there at mount never counts.
  const ownSendKeysRef = useRef<ReadonlySet<string> | null>(null);
  useLayoutEffect(() => {
    const keys = new Set<string>();
    let sent = false;
    for (const item of resolvedItems) {
      if (item.kind !== "user-message" || !item.delivery || item.delivery.state === "failed") {
        continue;
      }
      const key = item.reconciliationKey ?? item.id;
      keys.add(key);
      if (ownSendKeysRef.current && !ownSendKeysRef.current.has(key)) sent = true;
    }
    ownSendKeysRef.current = keys;
    if (sent && autoFollow && followOwnSend) returnToTip();
  }, [autoFollow, followOwnSend, resolvedItems, returnToTip]);

  return {
    requestOlderIfUnderfilled,
    scheduleQuestionNav,
    jumpToQuestion,
    driveFollow,
    returnToTip,
  };
}

type TimelineFollow = ReturnType<typeof useTimelineFollow>;

/** Keeping the reader's place when content above or below changes height. */
function useTimelineLayout({
  source,
  reading,
  folds,
  pin,
  input,
  follow,
  autoFollow,
  hasOlder,
  loadingOlder,
  onLoadOlder,
  hasNewer,
  loadingNewer,
  onLoadNewer,
}: {
  source: TimelineSource;
  reading: ReadingState;
  folds: LiveFolds;
  pin: TimelinePin;
  input: ReaderInput;
  follow: TimelineFollow;
  autoFollow: boolean;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: OlderHistoryLoader | undefined;
  hasNewer: boolean;
  loadingNewer: boolean;
  onLoadNewer: (() => unknown) | undefined;
}) {
  const {
    scrollRef,
    searchTargetRef,
    sourceItems,
    olderBoundaryKey,
    requestNewer,
    previousSourceIdsRef,
    previousSourceBoundaryRef,
    readingAnchorRef,
    settlementRef,
    settlementAnimationRef,
    olderPageBudgetRef,
    olderDemand,
    setOlderDemand,
    readableTurns,
  } = source;
  const {
    topSentinelRef,
    bottomSentinelRef,
    previousBulkFirstKeyRef,
    allGroups,
    setBulkActive,
    olderPrefetchArmedRef,
    olderPrefetchArmed,
    setOlderPrefetchArmed,
    olderLoadAttemptRef,
    setUnderfillSettledAttempt,
    resizeFollowRafRef,
    questionNavMinViewportRef,
    scheduleQuestionNavRef,
    setAwayFromTip,
    firstGroupKey,
    opensWithOwnSend,
    revealed,
    setRevealed,
    pinnedRef,
    hasNewerRef,
    wantPinRef,
    pendingJumpToStartRef,
    previousFirstItemIdRef,
    previousScrollHeightRef,
    lastScrollTopRef,
    lastMaxScrollRef,
    lastScrollHeightRef,
    lastClientHeightRef,
    disclosureKeepsUnpinnedRef,
    disclosureToggleRef,
    tipGapBeforeCommitRef,
    pendingReaderLeaveRef,
    foldMemoryRef,
  } = reading;
  const {
    userMessageDisclosureMemoryRef,
    seenActivityIdsRef,
    firstItemGroupKeyRef,
    firstItemGroupOffsetTopRef,
    firstItemContentTopRef,
    firstItemId,
    bulkRender,
    groups,
  } = folds;
  const {
    applyPinned,
    rearmOlderPrefetchAfterLeavingTop,
    revealedRef,
    contentShrinkBaselineRef,
    syncScrollBaseline,
    writeScrollTop,
    clearPendingReaderLeave,
    clearReaderIntent,
    stopFollow,
  } = pin;
  const { snapToBottom } = input;
  const { requestOlderIfUnderfilled, scheduleQuestionNav, driveFollow } = follow;

  // The single post-commit scroll authority. Runs after EVERY commit (no dep
  // list): any commit may change content height, and the decision is cheap.
  // Also the ONLY writer of the prepend-correction baselines
  // (previousFirstItemIdRef / previousScrollHeightRef / group offset maps).
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- Deliberately runs after every commit.
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node) {
      return;
    }
    const previousFirstItemId = previousFirstItemIdRef.current;
    const previousFirstItemGroupKey = firstItemGroupKeyRef.current;
    const previousFirstItemGroupOffsetTop = firstItemGroupOffsetTopRef.current;
    const previousItemContentTop = firstItemContentTopRef.current;
    const previousScrollTop = lastScrollTopRef.current;
    const previousMaxScroll = lastMaxScrollRef.current;
    const wasAtLiveTailBeforeCommit =
      previousMaxScroll <= 1 ||
      previousMaxScroll - previousScrollTop < Math.min(PIN_THRESHOLD_PX, previousMaxScroll);
    const firstItemChanged = !!previousFirstItemId && firstItemId !== previousFirstItemId;
    const sourceChanged = olderBoundaryKey !== previousSourceBoundaryRef.current;
    const retainedSource =
      sourceItems?.some((item) => previousSourceIdsRef.current.has(item.id)) ?? false;
    const prepended = sourceChanged && retainedSource;
    previousSourceBoundaryRef.current = olderBoundaryKey;
    previousSourceIdsRef.current = new Set(sourceItems?.map((item) => item.id));
    const readingAnchor = readingAnchorRef.current;
    readingAnchorRef.current = null;
    const tipGapBeforeCommit = tipGapBeforeCommitRef.current;
    tipGapBeforeCommitRef.current = null;
    const settlement = settlementRef.current;
    settlementRef.current = null;
    const attempt = olderLoadAttemptRef.current;
    const committedZeroOverlapOlderReplacement = !!(
      attempt?.[2]?.committed &&
      sourceChanged &&
      !retainedSource
    );
    const restorePrependAnchor = () => {
      const correction = readingAnchor && timelineAnchorCorrection(node, readingAnchor);
      if (correction != null) {
        if (Math.abs(correction) > 1) writeScrollTop(node, node.scrollTop + correction);
        return;
      }
      // Keep the reader on the same retained rows. Prefer the exact first-item
      // content coordinate (needed when a prepend merges inside one group),
      // then the retained group offset, then scrollHeight as a final fallback.
      // If native anchoring already applied the same shift, leave scrollTop.
      let delta: number | null = null;
      if (previousFirstItemId && previousItemContentTop != null) {
        const itemEl = node.querySelector(
          `[data-og-item="${cssEscapeAttribute(previousFirstItemId)}"]`,
        );
        if (itemEl instanceof HTMLElement) {
          const scrollerTop = node.getBoundingClientRect().top;
          const currentItemTop = itemEl.getBoundingClientRect().top - scrollerTop + node.scrollTop;
          delta = Math.round(currentItemTop - previousItemContentTop);
        }
      }
      const anchorKey = previousFirstItemGroupKey;
      const anchorEl =
        anchorKey != null
          ? node.querySelector(`[data-og-group-key="${cssEscapeAttribute(anchorKey)}"]`)
          : null;
      if (
        delta == null &&
        anchorEl instanceof HTMLElement &&
        previousFirstItemGroupOffsetTop != null
      ) {
        const moved = Math.round(anchorEl.offsetTop - previousFirstItemGroupOffsetTop);
        if (moved) {
          delta = moved;
        }
      }
      if (delta == null) {
        const heightDelta = Math.round(node.scrollHeight - previousScrollHeightRef.current);
        if (heightDelta > 0) {
          delta = heightDelta;
        }
      }
      if (delta != null) {
        const expected = previousScrollTop + delta;
        if (Math.abs(node.scrollTop - expected) > 2) {
          writeScrollTop(node, expected);
        }
      }
    };
    if (pendingJumpToStartRef.current && firstItemChanged) {
      // The oldest window landed — jump against the NEW DOM, and skip the
      // prepend correction (it would shift the reader away from the top).
      pendingJumpToStartRef.current = false;
      stopFollow();
      writeScrollTop(node, 0);
    } else if (wantPinRef.current && !hasNewer) {
      // Jump-to-latest was pressed on a history window and the tip window is
      // in THIS commit — consume pre-paint so the first tip frame is already
      // at the bottom (post-paint consumption flashed one clamped frame).
      wantPinRef.current = false;
      if (autoFollow) {
        applyPinned(true);
        snapToBottom(node);
      }
    } else if (committedZeroOverlapOlderReplacement) {
      // An oldest-directed bounded page can replace every previously mounted
      // row. Its receipt is the only causal proof that this is backward
      // progress rather than live-tail forward eviction. Anchor at the bottom
      // seam before recording this window's scroll baselines so an unpinned
      // reader stays adjacent to the history they were reading.
      clearPendingReaderLeave();
      stopFollow();
      writeScrollTop(node, maxScrollOf(node));
      if (attempt?.[1] === 1 && pinnedRef.current) {
        applyPinned(false);
      }
    } else if (prepended) {
      const olderAttemptState = olderLoadAttemptRef.current?.[1];
      const underfillOwned =
        !!olderLoadAttemptRef.current &&
        olderAttemptState !== 1 &&
        olderAttemptState !== 2 &&
        olderAttemptState !== 3;
      if (
        autoFollow &&
        pinnedRef.current &&
        !hasNewer &&
        !pendingReaderLeaveRef.current &&
        (wasAtLiveTailBeforeCommit || underfillOwned)
      ) {
        // Still following the live tip: underfill, or a prefetch the reader
        // started and then returned from. Park at the new tip. A stale pin
        // while they are actually up in a short window (gap is not inside
        // PIN_THRESHOLD of maxScroll, so wasAtLiveTail is false) restores.
        clearPendingReaderLeave();
        snapToBottom(node);
      } else {
        restorePrependAnchor();
        if (autoFollow && pinnedRef.current && !hasNewer) {
          // Geometry or a pending extension/programmatic leave proves the
          // reader was browsing history even if the pin ref has not settled.
          stopFollow();
          clearPendingReaderLeave();
          applyPinned(false);
        }
      }
    } else if (
      autoFollow &&
      !pinnedRef.current &&
      !hasNewer &&
      disclosureKeepsUnpinnedRef.current &&
      tipGapBeforeCommit !== null &&
      tipGapBeforeCommit <= 1 &&
      disclosureToggleRef.current?.element.isConnected === true &&
      disclosureToggleRef.current.expandedAtClick === "true" &&
      disclosureToggleRef.current.element.getAttribute("aria-expanded") === "false" &&
      !timelineHasSelection(node)
    ) {
      // A toggle keeps the view where the reader left it, but once the
      // reader has closed it again and sits at the very end, nothing is open
      // for them to read: new content follows like any reader at the tip,
      // instead of growing out of view behind a Jump to latest.
      disclosureKeepsUnpinnedRef.current = false;
      disclosureToggleRef.current = null;
      applyPinned(true);
      snapToBottom(node);
    } else if (!pinnedRef.current && readingAnchor && readableTurns) {
      // A live work row moves behind newly streamed prose. Correct only the
      // residual movement native anchoring did not absorb, using the reader's
      // retained paragraph/control rather than the moving row's outer box.
      const correction = timelineAnchorCorrection(node, readingAnchor);
      if (correction !== null && Math.abs(correction) > 1) {
        writeScrollTop(node, node.scrollTop + correction);
      }
      const focused = readingAnchor.find((anchor) => anchor.focused)?.element;
      if (
        focused &&
        node.contains(focused) &&
        node.ownerDocument.activeElement === node.ownerDocument.body
      ) {
        focused.focus({ preventScroll: true });
      }
    } else if (autoFollow && pinnedRef.current && !hasNewer) {
      // Load/remount (still hidden): hard-park. Live tip after reveal: ease.
      // Pending unarmed leave: tip *growth* must not yank (Vimium during stream).
      // Flat/shrink commits (fold) still recover — height did not grow under us.
      if (!revealedRef.current) {
        snapToBottom(node);
      } else if (pendingReaderLeaveRef.current) {
        if (node.scrollHeight <= lastScrollHeightRef.current) {
          clearPendingReaderLeave();
          driveFollow(node);
        }
      } else {
        driveFollow(node);
      }
    }
    // After a prepend, if restore left us below the top prefetch band,
    // re-arm so a later approach can load again. Still cooling while parked
    // inside the band (short pages) — that stops the y=0 load loop.
    if (prepended && !pinnedRef.current && node.scrollTop > OLDER_PREFETCH_MARGIN_PX) {
      rearmOlderPrefetchAfterLeavingTop(node);
    }
    scheduleQuestionNav();
    previousFirstItemIdRef.current = firstItemId;
    previousScrollHeightRef.current = node.scrollHeight;
    syncScrollBaseline(node);
    // offsetTop queries are O(groups); skip while pinned at the live tip
    // (every stream token used to remeasure the whole timeline).
    firstItemGroupKeyRef.current = groups[0]?.key ?? null;
    const needOffsets =
      prepended ||
      firstItemChanged ||
      !pinnedRef.current ||
      hasNewer ||
      firstItemContentTopRef.current == null;
    if (needOffsets) {
      const committedFirstGroupKey = firstItemGroupKeyRef.current;
      const firstGroupEl = committedFirstGroupKey
        ? node.querySelector(`[data-og-group-key="${cssEscapeAttribute(committedFirstGroupKey)}"]`)
        : null;
      firstItemGroupOffsetTopRef.current =
        firstGroupEl instanceof HTMLElement ? firstGroupEl.offsetTop : null;
      const firstItemEl = firstItemId
        ? node.querySelector(`[data-og-item="${cssEscapeAttribute(firstItemId)}"]`)
        : null;
      firstItemContentTopRef.current =
        firstItemId && firstItemEl instanceof HTMLElement
          ? firstItemEl.getBoundingClientRect().top -
            node.getBoundingClientRect().top +
            node.scrollTop
          : null;
    }

    if (settlement) settlementAnimationRef.current = animateTimelineSettlement(settlement);

    // Promise settlement is not itself permission to retry. A receipt-marked
    // accepted page retires its exact owner on this commit even when projection
    // is empty or merges into the same first item. Without that mark, retain
    // the compatibility fallback: a retained prior boundary proves prepend,
    // while a missing prior boundary is forward eviction and merely rebases.
    if (!attempt) {
      return;
    }
    if (!attempt[2]?.committed && attempt[0] === olderBoundaryKey) {
      return;
    }
    if (
      !attempt[2]?.committed &&
      attempt[0] &&
      !sourceItems?.find((entry) => entry.id === attempt[0])
    ) {
      attempt[0] = olderBoundaryKey;
      return;
    }
    if (!attempt[1] || !hasOlder) {
      setUnderfillSettledAttempt((olderLoadAttemptRef.current = null));
      return;
    }
    // Boundary progress retires the request owner. A late settlement from
    // that completed prefetch cannot mutate the new window's cooldown owner.
    olderLoadAttemptRef.current = [olderBoundaryKey, 2];
    // Bound automatic work, but let continued upward input replenish demand.
    // Only a committed first-party receipt proves that another page is safe.
    if (
      attempt[2]?.committed &&
      !pinnedRef.current &&
      hasOlder &&
      node.scrollTop <= OLDER_PREFETCH_MARGIN_PX &&
      olderPageBudgetRef.current > 0
    ) {
      olderPageBudgetRef.current -= 1;
      olderLoadAttemptRef.current = null;
      setOlderDemand((value) => value + 1);
    }
    rearmOlderPrefetchAfterLeavingTop(node);
    requestOlderIfUnderfilled(node);
  });

  // First paint / session remount: keep the scroller hidden, snap to tip for
  // two animation frames (late sync layout), then reveal. Does not change the
  // live tip-follow law used once `revealed` is true.
  useLayoutEffect(() => {
    if (revealed || !allGroups.length) {
      return;
    }
    let cancelled = false;
    let frame2 = 0;
    const park = () => {
      const node = scrollRef.current;
      if (node && autoFollow && pinnedRef.current && !hasNewerRef.current) {
        snapToBottom(node);
      }
    };
    park();
    if (opensWithOwnSend) {
      // Revealed in this commit, before the browser paints it.
      setRevealed(true);
      return;
    }
    const frame1 = requestFrame(() => {
      if (cancelled) {
        return;
      }
      park();
      frame2 = requestFrame(() => {
        if (cancelled) {
          return;
        }
        park();
        setRevealed(true);
      });
    });
    return () => {
      cancelled = true;
      cancelFrame(frame1);
      if (frame2) {
        cancelFrame(frame2);
      }
    };
  }, [
    revealed,
    allGroups.length,
    autoFollow,
    snapToBottom,
    opensWithOwnSend,
    scrollRef,
    pinnedRef,
    hasNewerRef,
    setRevealed,
  ]);

  // A cleared timeline (stream identity change) re-arms the reveal + prefetch
  // gate and returns to bottom-follow for the next session's first paint.
  useLayoutEffect(() => {
    if (allGroups.length > 0) {
      return;
    }
    if (revealed) {
      setRevealed(false);
    }
    if (olderPrefetchArmedRef.current) {
      olderPrefetchArmedRef.current = false;
      setOlderPrefetchArmed(false);
    }
    wantPinRef.current = false;
    pendingJumpToStartRef.current = false;
    previousFirstItemIdRef.current = null;
    previousScrollHeightRef.current = 0;
    lastScrollTopRef.current = 0;
    lastMaxScrollRef.current = 0;
    lastScrollHeightRef.current = 0;
    lastClientHeightRef.current = 0;
    firstItemGroupKeyRef.current = null;
    firstItemGroupOffsetTopRef.current = null;
    firstItemContentTopRef.current = null;
    foldMemoryRef.current.clear();
    userMessageDisclosureMemoryRef.current.clear();
    disclosureKeepsUnpinnedRef.current = false;
    clearReaderIntent();
    contentShrinkBaselineRef.current = null;
    seenActivityIdsRef.current.clear();
    applyPinned(true);
  }, [
    allGroups.length,
    revealed,
    applyPinned,
    clearReaderIntent,
    setRevealed,
    olderPrefetchArmedRef,
    setOlderPrefetchArmed,
    wantPinRef,
    pendingJumpToStartRef,
    previousFirstItemIdRef,
    previousScrollHeightRef,
    lastScrollTopRef,
    lastMaxScrollRef,
    lastScrollHeightRef,
    lastClientHeightRef,
    firstItemGroupKeyRef,
    firstItemGroupOffsetTopRef,
    firstItemContentTopRef,
    foldMemoryRef,
    userMessageDisclosureMemoryRef,
    disclosureKeepsUnpinnedRef,
    contentShrinkBaselineRef,
    seenActivityIdsRef,
  ]);

  // Parent commits cover the initial/history-loading cases. Disclosure state
  // changes are child-local, so the ResizeObserver below owns dynamic collapse
  // and expansion after mount.
  useEffect(() => {
    const node = scrollRef.current;
    if (node) {
      requestOlderIfUnderfilled(node);
    }
  });

  // Clear the bulk-paint marker a frame after it renders, so rows appended
  // live (streams, new turns) animate exactly as before.
  useLayoutEffect(() => {
    previousBulkFirstKeyRef.current = firstGroupKey;
    if (!bulkRender) {
      return;
    }
    setBulkActive(true);
    const frame = requestFrame(() => setBulkActive(false));
    return () => cancelFrame(frame);
  }, [bulkRender, firstGroupKey, previousBulkFirstKeyRef, setBulkActive]);

  // Prefetch older history only after the reader scrolls up from the tip.
  // Once armed, the sentinel trips early so backfill is usually rendered
  // (and its scroll delta corrected) before the reader reaches it. Gated so
  // a short prepend that leaves the sentinel intersecting cannot loop.
  useEffect(() => {
    const root = scrollRef.current;
    const target = topSentinelRef.current;
    if (
      !root ||
      !target ||
      !olderPrefetchArmed ||
      !hasOlder ||
      loadingOlder ||
      !onLoadOlder ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const intersecting = entries.some((entry) => entry.isIntersecting);
        if (!intersecting) {
          // Left the top band. A settled ordinary prefetch releases its exact
          // owner here; a still-pending request remains cooling so a quick
          // leave/re-enter cannot overlap it.
          const attempt = olderLoadAttemptRef.current;
          if (attempt?.[1] === 2 || attempt?.[1] === 3) {
            olderLoadAttemptRef.current = null;
          }
          return;
        }
        // Both automatic underfill and ordinary prefetch use one boundary
        // owner. In particular, live growth cannot arm a second sentinel load
        // while the short-window request that preceded it is still pending.
        if (olderLoadAttemptRef.current) {
          return;
        }
        const attempt: OlderLoadAttempt = (olderLoadAttemptRef.current = [olderBoundaryKey, 1]);
        const noProgress = () => {
          if (!scrollRef.current || olderLoadAttemptRef.current !== attempt) {
            return;
          }
          attempt[1] = 3;
          if (root.scrollTop > OLDER_PREFETCH_MARGIN_PX) {
            olderLoadAttemptRef.current = null;
          } else if (maxScrollOf(root) <= 1) {
            attempt[1] = 0;
            setUnderfillSettledAttempt(attempt);
          }
        };
        // Preserve legacy fire-and-forget top-band retries: the callback has
        // synchronously returned, but this visit remains cooling until exit.
        // Only rejection/throw/exact `false` is a no-progress receipt. Other
        // fulfillment retains the pending owner until boundary commit;
        // otherwise a delayed prepend could overlap a same-boundary request.
        if (
          !invokeOlderLoad(onLoadOlder, noProgress, attempt) &&
          olderLoadAttemptRef.current === attempt
        ) {
          olderLoadAttemptRef.current[1] = 2;
          requestOlderIfUnderfilled(root);
        }
      },
      { root, rootMargin: OLDER_PREFETCH_ROOT_MARGIN },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [
    firstGroupKey,
    hasOlder,
    loadingOlder,
    olderBoundaryKey,
    olderPrefetchArmed,
    olderDemand,
    onLoadOlder,
    requestOlderIfUnderfilled,
    scrollRef,
    topSentinelRef,
    olderLoadAttemptRef,
    setUnderfillSettledAttempt,
  ]);

  // History view: page forward when the reader nears the bottom of the current
  // non-tip window. Does not pull the whole gap — one density-bounded page.
  useEffect(() => {
    const root = scrollRef.current;
    const target = bottomSentinelRef.current;
    if (
      !root ||
      !target ||
      !hasNewer ||
      loadingNewer ||
      !onLoadNewer ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        // An underfilled history window has both sentinels visible. Advancing
        // it automatically would undo an explicit older-page navigation.
        if (maxScrollOf(root) > 1 && entries.some((entry) => entry.isIntersecting)) {
          requestNewer();
        }
      },
      { root, rootMargin: "0px 0px 1200px 0px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [
    hasNewer,
    loadingNewer,
    onLoadNewer,
    requestNewer,
    firstGroupKey,
    scrollRef,
    bottomSentinelRef,
  ]);

  // Late layout that React commits cannot see (images decoding, fonts, code
  // blocks) grows content without a commit. While pinned, soft-follow the tip;
  // unpinned: do nothing — chasing those shifts was the wobble. Coalesce RO
  // into one rAF.
  useEffect(() => {
    const node = scrollRef.current;
    const inner = node?.firstElementChild;
    if (!node || !inner || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(() => {
      if (resizeFollowRafRef.current != null) {
        return;
      }
      resizeFollowRafRef.current = requestFrame(() => {
        resizeFollowRafRef.current = null;
        const current = scrollRef.current;
        if (!current) {
          return;
        }
        // A viewport that shrank below the pill's minimum hides it now, not
        // on the next scroll.
        if (questionNavMinViewportRef.current > 0) scheduleQuestionNavRef.current();
        requestOlderIfUnderfilled(current);
        if (!autoFollow || !pinnedRef.current || hasNewerRef.current) {
          return;
        }
        // Still unveiling the first tip frame: hard-park (no ease settle).
        if (!revealedRef.current) {
          snapToBottom(current);
          return;
        }
        driveFollow(current);
      });
    });
    observer.observe(inner);
    // The scroller's own box moves the bottom too (window resize, composer
    // growing): clientHeight changes with no inner resize and no commit.
    observer.observe(node);
    return () => {
      observer.disconnect();
      if (resizeFollowRafRef.current != null) {
        cancelFrame(resizeFollowRafRef.current);
        resizeFollowRafRef.current = null;
      }
    };
  }, [
    autoFollow,
    driveFollow,
    requestOlderIfUnderfilled,
    snapToBottom,
    scrollRef,
    resizeFollowRafRef,
    questionNavMinViewportRef,
    scheduleQuestionNavRef,
    pinnedRef,
    hasNewerRef,
    revealedRef,
  ]);

  // Entering a non-tip history window: drop any live pin so the page bottom
  // cannot re-stick follow across loadNewer. Leaving it (the tip window
  // landed): honor a pending Jump-to-latest, or re-pin a reader already parked
  // at what just became the live bottom — paging forward to the tip must not
  // strand them unpinned watching new content grow below.
  useEffect(() => {
    // Closing find is paint-only; it must not trigger this history-to-tip rule.
    if (searchTargetRef.current) return;
    if (hasNewer) {
      stopFollow();
      applyPinned(false);
      return;
    }
    const node = scrollRef.current;
    if (!node) {
      return;
    }
    if (wantPinRef.current) {
      wantPinRef.current = false;
      if (autoFollow) {
        applyPinned(true);
        snapToBottom(node);
      }
      return;
    }
    if (autoFollow && !pinnedRef.current && isNearBottom(node)) {
      applyPinned(true);
    }
  }, [
    hasNewer,
    autoFollow,
    applyPinned,
    snapToBottom,
    stopFollow,
    searchTargetRef,
    scrollRef,
    wantPinRef,
    pinnedRef,
  ]);

  // After the scroll authority above has settled each commit, record whether
  // the reader is away from the tip (content can land below an unpinned
  // reader without any scroll event).
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- Deliberately runs after every commit.
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (node && !pinnedRef.current) setAwayFromTip(!isNearBottom(node));
  });
}

/** What a scroll means: reading, leaving the newest message or asking for earlier history. */
function useTimelineScroll({
  source,
  reading,
  pin,
  follow,
  autoFollow,
  hasNewer,
}: {
  source: TimelineSource;
  reading: ReadingState;
  pin: TimelinePin;
  follow: TimelineFollow;
  autoFollow: boolean;
  hasNewer: boolean;
}) {
  const { scrollRef } = source;
  const {
    olderPrefetchArmedRef,
    setOlderPrefetchArmed,
    setAwayFromTip,
    pinnedRef,
    wantPinRef,
    lastScrollTopRef,
    lastMaxScrollRef,
    readerIntentArmRef,
    readerIntentStartRef,
    programmaticScrollRef,
    disclosureKeepsUnpinnedRef,
    pendingReaderLeaveRef,
  } = reading;
  const {
    applyPinned,
    rearmOlderPrefetchAfterLeavingTop,
    followRef,
    syncScrollBaseline,
    cancelLeaveFallback,
    clearPendingReaderLeave,
    clearReaderIntent,
    stopFollow,
    releasePinAfterScrollSettled,
    scheduleLeaveFallback,
    requestEarlierFromReader,
  } = pin;
  const { scheduleQuestionNav, driveFollow } = follow;

  // Pinned: layout/camera recover tip debt; wheel/keys/pointer-arm unpin
  // immediately; extension jumps settle via scrollend (or one-rAF fallback).
  // Do not tip-follow-yank an in-flight unarmed scroll-away — that ate Vimium.
  const onScroll = () => {
    const node = scrollRef.current;
    if (!node) {
      return;
    }
    // Only an unpinned reader's distance matters for the jump.
    if (!pinnedRef.current) setAwayFromTip(!isNearBottom(node));
    scheduleQuestionNav();
    const previousTop = lastScrollTopRef.current;
    const previousMaxScroll = lastMaxScrollRef.current;
    const nextTop = node.scrollTop;
    const nextMaxScroll = maxScrollOf(node);
    const nextHeight = node.scrollHeight;
    const readerUp = readerScrollUpPx(previousTop, nextTop, previousMaxScroll, nextMaxScroll);
    const maxFell = nextMaxScroll < previousMaxScroll - 1;
    const readerArmed = readerIntentArmRef.current;
    const readerIntentStart = readerIntentStartRef.current;
    const cumulativeReaderUp =
      readerArmed && readerIntentStart
        ? readerScrollUpPx(
            readerIntentStart.scrollTop,
            nextTop,
            readerIntentStart.maxScroll,
            nextMaxScroll,
          )
        : readerUp;
    const heightShrunk =
      followRef.current.lastHeight > 0 &&
      nextHeight < followRef.current.lastHeight - TIP_FOLLOW_SHRINK_EPS_PX;
    // Consume all pending camera-write echoes (browsers may coalesce writes).
    const programmatic = programmaticScrollRef.current > 0;
    if (programmatic) {
      programmaticScrollRef.current = 0;
    }
    if (disclosureKeepsUnpinnedRef.current) {
      stopFollow();
      applyPinned(false);
      syncScrollBaseline(node);
      return;
    }

    if (programmatic && !pinnedRef.current) {
      // Restore/camera writes while reading history are not a return to the tip.
      // Still expire a pending Jump-to-latest latch: the in-window jump itself
      // is a programmatic snap, and a later reader scroll-away can arrive
      // before that echo is consumed. Skipping this left the latch armed and
      // snapped the reader when hasNewer later flipped false.
      syncScrollBaseline(node);
      if (wantPinRef.current && !isNearBottom(node)) {
        wantPinRef.current = false;
      }
      return;
    }

    if (autoFollow && pinnedRef.current && !hasNewer) {
      // Fold / composer / SessionChrome: viewport shrink raises maxScroll without
      // growing content. Must hit tipFollow before we adopt the new clientHeight
      // (the near-bottom branch used to poison lastClientHeight and skip glue).
      const previousClient = followRef.current.lastClientHeight;
      const viewportShrunk =
        previousClient > 0 && node.clientHeight < previousClient - TIP_FOLLOW_SHRINK_EPS_PX;
      // Fold / composer content shrink: compensate before baseline sync so
      // driveFollow still sees the pre-shrink scrollTop (avoid double-subtract).
      if (heightShrunk || maxFell || viewportShrunk) {
        clearReaderIntent();
        clearPendingReaderLeave();
        driveFollow(node);
        return;
      }
      if (programmatic) {
        // Camera-write echo: consume it, sync the SHELL baselines only. The
        // camera's growth baselines (lastHeight / lastClientHeight) belong to
        // tipFollowStep — adopting them here made every echo "consume" growth
        // that arrived without a commit (motion/Radix height animations of
        // nested tools, late layout). Echoes fire before rAF callbacks, so the
        // step saw frameGrowth=0, never heated, and the cold ~42px/s settle
        // let bursty growth park the tip under the chrome.
        syncScrollBaseline(node);
        return;
      }
      syncScrollBaseline(node);
      const nearBottomPinned = isNearBottom(node);
      if (nearBottomPinned) {
        clearPendingReaderLeave();
      }
      // Pointer-dragged scroll-up away from tip. Layout churn never arms this.
      if (readerArmed && cumulativeReaderUp > TIP_FOLLOW_READER_UP_EPS_PX && !nearBottomPinned) {
        clearReaderIntent();
        requestEarlierFromReader();
        rearmOlderPrefetchAfterLeavingTop(node);
        return;
      }
      // Tip grew under a still viewport (no reader-up): track the new growth
      // immediately and ease only any debt that already existed.
      // Reader/extension scroll-up in progress: do not yank — scrollend decides.
      // Near-bottom with tipDebt≈0 stays the quiet path (do not broaden follow
      // inside PIN_THRESHOLD — that fights small intentional scroll-ups).
      if (!nearBottomPinned && readerUp <= TIP_FOLLOW_READER_UP_EPS_PX) {
        if (!pendingReaderLeaveRef.current) {
          driveFollow(node);
        }
      } else if (!nearBottomPinned && readerUp > TIP_FOLLOW_READER_UP_EPS_PX) {
        pendingReaderLeaveRef.current = true;
        scheduleLeaveFallback();
      }
      // Near-bottom reader jiggle: stay quiet, and leave the camera's growth
      // baselines alone — adopting them here stole the heat of growth the
      // step had not seen yet (the next driveFollow then settled cold and
      // parked short inside the pin band).
      return;
    }

    syncScrollBaseline(node);
    if (programmatic) {
      // Anchor restoration is never permission to resume tip-follow.
      return;
    }
    const nearBottom = isNearBottom(node);

    // Re-pin only when the reader moved toward/at the tip. Prepend restore
    // and overflow-anchor raise scrollTop by roughly the same amount as
    // maxScroll; treating that as a scroll-down
    // re-pinned a compact-tail history reader (their preserved gap falls
    // inside PIN_THRESHOLD once the window is tall) and snapped them back.
    // A commit may already have adopted this scroll position into the layout
    // baseline. Explicit wheel/key/pointer intent retains its own start so
    // returning to the tip still re-pins after that interleaving.
    // Passive wheel handlers may run after compositor scrolling; retain the
    // earlier layout baseline when it still contains that reader movement.
    const returnStart =
      readerIntentStart && readerIntentStart.scrollTop <= previousTop ? readerIntentStart : null;
    const inserted = Math.max(0, nextMaxScroll - (returnStart?.maxScroll ?? previousMaxScroll));
    const towardTip = nextTop - (returnStart?.scrollTop ?? previousTop) - inserted;
    // Explicit intent may reach the exact live bottom despite intervening
    // streaming growth. Keep subtracting that growth: native anchoring alone
    // conserves the gap and must never qualify as reader movement.
    const explicitReturnToBottom = returnStart !== null && nextMaxScroll - nextTop <= 1;
    const nextPinned =
      !hasNewer && nearBottom && towardTip > 0.5 && (inserted <= 1 || explicitReturnToBottom);
    if (!nextPinned) {
      stopFollow();
    }
    const focused = node.ownerDocument.activeElement;
    if (
      nextPinned &&
      focused instanceof HTMLElement &&
      focused.hasAttribute("data-og-prompt") &&
      node.contains(focused)
    ) {
      // Question navigation focuses its destination. Returning to the live
      // tip releases that stale reader ownership before the commit snapshot.
      node.focus({ preventScroll: true });
    }
    applyPinned(nextPinned);
    // A far-from-bottom scroll while a Jump-to-latest is pending is the reader
    // changing their mind: drop the latch, or a stale one (host rejected or
    // never flipped hasNewer) would fire a surprise pin + snap whenever the
    // reader later pages to the tip themselves. Our own snaps land AT the
    // bottom, so their echoes read nearBottom and keep a live latch.
    if (wantPinRef.current && !nearBottom) {
      wantPinRef.current = false;
    }
    if (nextPinned) {
      clearReaderIntent();
      return;
    }
    if (readerIntentStart) {
      // This scroll already accounted for the gesture's movement. Retain a
      // fresh start for continuous input across the next commit, not stale
      // movement that could turn a later native clamp into a return to tip.
      readerIntentStartRef.current = { scrollTop: nextTop, maxScroll: nextMaxScroll };
    }
    if (!olderPrefetchArmedRef.current) {
      olderPrefetchArmedRef.current = true;
      setOlderPrefetchArmed(true);
    }
    // Re-arm older prefetch only after leaving the top band (scroll down into
    // content). Never re-arm/load from continued scroll toward y=0.
    rearmOlderPrefetchAfterLeavingTop(node);
  };

  const onScrollEnd = () => {
    const node = scrollRef.current;
    if (!node) {
      return;
    }
    cancelLeaveFallback();
    // Engines can emit scrollend between tiny pointer steps. Keep the pinned
    // gesture's cumulative leave budget until it actually leaves the tip.
    if (!pinnedRef.current || !readerIntentArmRef.current) clearReaderIntent();
    if (disclosureKeepsUnpinnedRef.current) {
      programmaticScrollRef.current = 0;
      stopFollow();
      applyPinned(false);
      syncScrollBaseline(node);
      return;
    }
    if (programmaticScrollRef.current > 0) {
      programmaticScrollRef.current = 0;
      syncScrollBaseline(node);
      return;
    }
    releasePinAfterScrollSettled(node);
  };
  // React 18 has no `onScrollEnd` prop: it warns and never calls it, while
  // `supportsScrollEndEvent()` still makes the camera wait for scrollend. A
  // native listener (re-bound each commit, so it always sees this render's
  // handler and scroller) works on every supported React version.
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    node.addEventListener("scrollend", onScrollEnd);
    return () => node.removeEventListener("scrollend", onScrollEnd);
  });

  return { onScroll };
}

type TimelineScroll = ReturnType<typeof useTimelineScroll>;

/** The timeline itself. */
function MessageTimelineView({
  source,
  reading,
  folds,
  pin,
  input,
  follow,
  scroll,
  resolveLink,
  artifactScope,
  renderMessageSender,
  onOpenSession,
  resolveSessionTitle,
  renderAllowanceExhausted,
  allowanceExhaustedLabels,
  resolveProviderLogo,
  computeLabel,
  autoFollow,
  showMessageRepositories,
  onAnnotate,
  floatingControls,
  draftAnnotations,
  onDraftAnnotationSelect,
  hasOlder,
  loadingOlder,
  onJumpToStart,
  loadingOldest,
  hasNewer,
  loadingNewer,
  trailingState,
  emptyState,
  className,
  t,
  agentSignals,
}: {
  source: TimelineSource;
  reading: ReadingState;
  folds: LiveFolds;
  pin: TimelinePin;
  input: ReaderInput;
  follow: TimelineFollow;
  scroll: TimelineScroll;
  resolveLink: OpenGeniLinkResolver | undefined;
  artifactScope: ArtifactLinkScope | undefined;
  renderMessageSender: RenderMessageSender | undefined;
  onOpenSession: ((sessionId: string) => void) | undefined;
  resolveSessionTitle: ResolveSessionTitle | undefined;
  renderAllowanceExhausted: RenderAllowanceExhausted | undefined;
  allowanceExhaustedLabels: Partial<AllowanceLabels> | undefined;
  resolveProviderLogo: ((providerDomain: string) => string | null | undefined) | undefined;
  computeLabel: string | null;
  autoFollow: boolean;
  showMessageRepositories: boolean;
  onAnnotate: ((annotation: DraftTimelineAnnotation) => void) | undefined;
  floatingControls: boolean;
  draftAnnotations: readonly DraftTimelineAnnotation[] | undefined;
  onDraftAnnotationSelect: ((id: string) => void) | undefined;
  hasOlder: boolean;
  loadingOlder: boolean;
  onJumpToStart: (() => void | Promise<void>) | undefined;
  loadingOldest: boolean;
  hasNewer: boolean;
  loadingNewer: boolean;
  trailingState: ReactNode;
  emptyState: ReactNode;
  className: string | undefined;
  t: OpenGeniText;
  agentSignals: boolean;
}) {
  const {
    scrollRef,
    resolvedItems,
    latestAgentMessageId,
    searchItem,
    searchRevealKey,
    newerBoundaryKey,
    newerRetryButtonRef,
    newerRetryPending,
    newerFailure,
    requestNewer,
    readingAnchorRef,
    settlementRef,
    stopSettlement,
    readableTurns,
    annotationSources,
  } = source;
  const {
    topSentinelRef,
    bottomSentinelRef,
    pinned,
    releaseProgress,
    olderPrefetchArmed,
    underfillSettledAttempt,
    underfillRetryReadyRef,
    questionNav,
    jumpPillShown,
    revealed,
    pinnedRef,
    pendingJumpToStartRef,
    jumpToStartSeqRef,
    disclosureKeepsUnpinnedRef,
    disclosureToggleRef,
    tipGapBeforeCommitRef,
    pendingReaderLeaveRef,
    foldMemoryRef,
  } = reading;
  const {
    reportLiveFold,
    seenActivityIdsRef,
    underfillRetryReady,
    bulkRender,
    groups,
    liveNoteFolds,
    turnsWithOutput,
    skillTitles,
    unloadedStepTurns,
  } = folds;
  const { applyPinned, revealedRef, releasePinFromReader, touchPositionRef } = pin;
  const { onWheel, onPointerDown, onKeyDown, timelineGroupEntryContext } = input;
  const { requestOlderIfUnderfilled, jumpToQuestion, returnToTip } = follow;
  const { onScroll } = scroll;

  const questionNavButton = questionNav ? (
    <motion.button
      key="question-nav"
      {...NAV_FADE}
      type="button"
      data-og-question-nav=""
      data-og-jump-to-question=""
      title={t("messageTimeline.backToYourMessage")}
      onClick={() => jumpToQuestion(questionNav.key)}
      className={NAV_BUTTON_CLASS}
    >
      <ArrowUpIcon aria-hidden className="size-4" />
      <span className="sr-only">{t("messageTimeline.backToYourMessage")}</span>
    </motion.button>
  ) : null;
  const jumpToLatestButton = jumpPillShown ? (
    <motion.button
      key="jump-to-latest"
      {...NAV_FADE}
      type="button"
      data-og-jump-to-latest=""
      title={t("messageTimeline.jumpToLatest")}
      onClick={returnToTip}
      className={NAV_BUTTON_CLASS}
    >
      <ArrowDownIcon aria-hidden className="size-4" />
      <span className="sr-only">{t("messageTimeline.jumpToLatest")}</span>
    </motion.button>
  ) : null;

  const timeline = (
    <AllowancePresentationProvider
      render={renderAllowanceExhausted}
      labels={allowanceExhaustedLabels}
    >
      <LightboxProvider>
        <FoldMemoryProvider value={foldMemoryRef.current}>
          <LiveNoteFoldContext.Provider value={reportLiveFold}>
            <SeenActivityIdsProvider value={seenActivityIdsRef.current}>
              <TimelineComputeLabelProvider value={computeLabel ?? null}>
                <EntranceAnimationProvider value={false}>
                  <TooltipProvider delayDuration={400}>
                    <TimelineAnnotationSourceRootContext.Provider value={scrollRef}>
                      <div
                        className={cn("og-root relative flex min-h-0 flex-col", className)}
                        // Sticky insets start at the scroller's padded content edge
                        // (pt-16). Subtract exactly that padding so an expanded work
                        // header pins flush to the scrollport. Pinning it lower left a
                        // band of scrolling rows visible above the header, which then
                        // looked like it floated over the middle of the timeline.
                        style={{ "--og-work-header-top": "-4rem" } as CSSProperties}
                      >
                        {onAnnotate ? (
                          <LazyPart onLoadFailure="hide">
                            <TimelineAnnotationSelection
                              rootRef={scrollRef}
                              sources={annotationSources}
                              onAnnotate={onAnnotate}
                            />
                          </LazyPart>
                        ) : null}
                        {/* Pinned: anchoring off so the tip-follow camera owns the motion.
          Unpinned: native scroll anchoring holds the reader's place. */}
                        <div
                          ref={scrollRef}
                          data-og-timeline-scroller=""
                          data-og-bottom-follow={
                            autoFollow && pinned && !hasNewer ? "true" : "false"
                          }
                          tabIndex={-1}
                          onScroll={onScroll}
                          onWheel={onWheel}
                          // Copy selected text without the timeline's colours and
                          // backgrounds; the browser would otherwise paste them along.
                          onCopy={(event) =>
                            copySelectionWithoutPageStyles(event, event.currentTarget)
                          }
                          onTouchStart={(event) => {
                            stopSettlement();
                            const touch = event.touches.length === 1 ? event.touches[0] : undefined;
                            touchPositionRef.current = touch
                              ? { x: touch.clientX, y: touch.clientY }
                              : null;
                          }}
                          onTouchMove={(event) => {
                            const touch = event.touches[0];
                            const previous = touchPositionRef.current;
                            if (!touch || !previous || event.touches.length !== 1) {
                              touchPositionRef.current = null;
                              return;
                            }
                            const deltaX = previous.x - touch.clientX;
                            const deltaY = previous.y - touch.clientY;
                            if (Math.max(Math.abs(deltaX), Math.abs(deltaY)) < 4) return;
                            touchPositionRef.current = { x: touch.clientX, y: touch.clientY };
                            onWheel({
                              deltaX,
                              deltaY,
                              target: event.target,
                              currentTarget: event.currentTarget,
                            });
                          }}
                          onTouchEnd={() => {
                            touchPositionRef.current = null;
                          }}
                          onTouchCancel={() => {
                            touchPositionRef.current = null;
                          }}
                          onClickCapture={(event) => {
                            if (!eventFromScrollerDom(event)) return;
                            const target =
                              event.target instanceof Element
                                ? event.target.closest("button[aria-expanded]")
                                : null;
                            // An in-place disclosure keeps its toggle where the reader
                            // left it. A menu or dialog opener changes nothing here.
                            const popup = target?.getAttribute("aria-haspopup");
                            if (target && (popup === null || popup === "false")) {
                              if (target.hasAttribute("data-og-work-header")) {
                                const key = target
                                  .closest("[data-og-group-key]")
                                  ?.getAttribute("data-og-group-key");
                                const work = groups.find((entry) => entry.key === key)?.group;
                                releaseProgress(work?.kind === "activity" ? work.id : null);
                              }
                              releasePinFromReader();
                              disclosureKeepsUnpinnedRef.current = true;
                              disclosureToggleRef.current = {
                                element: target,
                                expandedAtClick: target.getAttribute("aria-expanded"),
                              };
                            }
                          }}
                          onFocusCapture={(event) => {
                            // Focus is not reading position: pressing a card's button
                            // (Chromium focuses it) or a card handing focus to the next
                            // one leaves follow alone. Focus that scrolls the view away
                            // from the tip unpins through the scroll path like any
                            // other navigation. Only a settle ease yields to it.
                            if (
                              readableTurns &&
                              event.target !== event.currentTarget &&
                              eventFromScrollerDom(event)
                            ) {
                              stopSettlement();
                            }
                          }}
                          onPointerDown={onPointerDown}
                          onKeyDown={onKeyDown}
                          style={
                            groups.length > 0 && !revealed ? { visibility: "hidden" } : undefined
                          }
                          className={cn(
                            // tabIndex=-1 is programmatic only — never paint a focus ring on
                            // the whole scroller (click + Shift used to flash a blue outline).
                            "min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-16 pb-6 sm:px-6 outline-hidden",
                            autoFollow && pinned && !hasNewer
                              ? "[overflow-anchor:none]"
                              : "[overflow-anchor:auto]",
                          )}
                        >
                          <TimelineBeforeLayout
                            capture={() => {
                              // Selectionchange can arrive after this commit: a fresh
                              // selection still owns the view before React moves it.
                              if (readableTurns && timelineHasSelection(scrollRef.current)) {
                                releasePinFromReader();
                              }
                              readingAnchorRef.current =
                                !pinnedRef.current && scrollRef.current
                                  ? captureTimelineAnchor(scrollRef.current)
                                  : null;
                              tipGapBeforeCommitRef.current = scrollRef.current
                                ? maxScrollOf(scrollRef.current) - scrollRef.current.scrollTop
                                : null;
                              settlementRef.current =
                                readableTurns &&
                                autoFollow &&
                                pinnedRef.current &&
                                revealedRef.current &&
                                !hasNewer &&
                                !pendingReaderLeaveRef.current &&
                                !disclosureKeepsUnpinnedRef.current &&
                                !prefersReducedMotion() &&
                                scrollRef.current
                                  ? captureTimelineSettlement(scrollRef.current, groups)
                                  : null;
                            }}
                          >
                            <div className="relative mx-auto flex w-full max-w-3xl flex-col gap-5">
                              <AnimatePresence>
                                {loadingOlder ||
                                loadingOldest ||
                                (hasOlder && onJumpToStart && olderPrefetchArmed) ||
                                underfillRetryReady ? (
                                  // Reserved top gutter: controls scroll with history and cannot
                                  // cover a disclosure. Visibility never changes content height.
                                  <motion.div
                                    initial={{ opacity: 0, y: -6 }}
                                    animate={{ opacity: 1, y: 0 }}
                                    exit={{ opacity: 0, y: -6 }}
                                    transition={{ duration: 0.15, ease: "easeOut" }}
                                    data-og-loading-older=""
                                    aria-live="polite"
                                    className="pointer-events-none absolute inset-x-0 -top-11 z-10 flex justify-center"
                                  >
                                    {loadingOlder || loadingOldest ? (
                                      <span className={LOADING_CHIP_CLASS}>
                                        <ShimmerText>
                                          {loadingOldest
                                            ? t("messageTimeline.jumpingToStart")
                                            : t("messageTimeline.loadingEarlierActivity")}
                                        </ShimmerText>
                                      </span>
                                    ) : null}
                                    {hasOlder &&
                                    !loadingOlder &&
                                    !loadingOldest &&
                                    (underfillRetryReady || onJumpToStart) ? (
                                      <button
                                        type="button"
                                        data-og-retry={underfillRetryReady || undefined}
                                        data-og-jump-to-start={!underfillRetryReady || undefined}
                                        onClick={() => {
                                          const node = scrollRef.current;
                                          if (underfillRetryReady) {
                                            if (node && underfillRetryReadyRef.current) {
                                              // AnimatePresence retains this handler during
                                              // exit. Current authorization plus the exact
                                              // attempt check prevent stale dispatch.
                                              requestOlderIfUnderfilled(
                                                node,
                                                underfillSettledAttempt!,
                                              );
                                            }
                                            return;
                                          }
                                          applyPinned(false);
                                          pendingJumpToStartRef.current = true;
                                          const seq = ++jumpToStartSeqRef.current;
                                          void Promise.resolve(onJumpToStart!()).then(
                                            () => {
                                              // The commit that swaps in the oldest window consumes
                                              // the flag against the new DOM; this write covers the
                                              // already-committed order and the no-window-change
                                              // case (jumping within the current window).
                                              const scroller = scrollRef.current ?? node;
                                              if (scroller) {
                                                scroller.scrollTop = 0;
                                              }
                                              // A host may resolve without ever changing the
                                              // window (already on the oldest page). Any swap
                                              // commit runs its layout effect before the next
                                              // frame, so a flag still armed by then is the
                                              // no-change case — clear it, or a LATER prepend
                                              // would spuriously jump the reader to the top.
                                              requestFrame(() => {
                                                if (jumpToStartSeqRef.current === seq) {
                                                  pendingJumpToStartRef.current = false;
                                                }
                                              });
                                            },
                                            () => {
                                              if (jumpToStartSeqRef.current === seq) {
                                                pendingJumpToStartRef.current = false;
                                              }
                                            },
                                          );
                                        }}
                                        className="pointer-events-auto rounded-full border border-og-border px-3 py-1.5 text-og-control"
                                      >
                                        {underfillRetryReady
                                          ? underfillSettledAttempt?.[2]?.tailPreserved
                                            ? t("messageTimeline.loadEarlierActivity")
                                            : t("messageTimeline.retryEarlierActivity")
                                          : t("messageTimeline.jumpToStart")}
                                      </button>
                                    ) : null}
                                  </motion.div>
                                ) : null}
                              </AnimatePresence>
                              {!groups.length
                                ? (emptyState ?? (
                                    <p className="py-10 text-center text-og-menu text-og-fg-subtle">
                                      {t("messageTimeline.noActivityYet")}
                                    </p>
                                  ))
                                : null}
                              {hasOlder && olderPrefetchArmed ? (
                                // Overlaid, not a layout row: mounting/unmounting the sentinel
                                // must never shift content (that shift was itself a wobble).
                                // End at the scroll origin above the pt-16 gutter so the
                                // observer and scrollTop cooldown share the same 400px band.
                                <div
                                  ref={topSentinelRef}
                                  data-og-top-sentinel=""
                                  data-og-timeline-chrome=""
                                  aria-hidden="true"
                                  className="pointer-events-none absolute inset-x-0 -top-16 h-px -translate-y-full"
                                />
                              ) : null}
                              {groups.map(({ group, key, entranceEnabled }, index) => {
                                return (
                                  <TimelineSearchRevealContext.Provider
                                    key={key}
                                    value={
                                      searchItem &&
                                      timelineGroupItemIds(group).includes(searchItem.id)
                                        ? searchRevealKey
                                        : null
                                    }
                                  >
                                    <TimelineGroupEntry
                                      groupKey={key}
                                      group={group}
                                      nextGroup={groups[index + 1]?.group}
                                      startupDismissed={
                                        group.kind === "activity" &&
                                        group.items.some(
                                          (item) => item.turnId && turnsWithOutput.has(item.turnId),
                                        )
                                      }
                                      entranceEnabled={entranceEnabled}
                                      liveEntranceEnabled={
                                        group.kind === "activity" ? !bulkRender : undefined
                                      }
                                      noteFolded={
                                        group.kind === "item"
                                          ? liveNoteFolds.get(group.item.id)
                                          : undefined
                                      }
                                      context={timelineGroupEntryContext}
                                    />
                                  </TimelineSearchRevealContext.Provider>
                                );
                              })}
                              {groups.length > 0 && trailingState ? (
                                <div data-og-timeline-trailing-state="">{trailingState}</div>
                              ) : null}
                              {hasNewer && newerFailure?.key === newerBoundaryKey ? (
                                <div
                                  data-og-newer-error=""
                                  className="flex flex-col items-center gap-2 px-4 py-3 text-center text-og-menu text-og-fg-muted"
                                >
                                  <p role="status" className="max-w-prose [overflow-wrap:anywhere]">
                                    {t("messageTimeline.couldnTLoadLaterActivity", {
                                      message: newerFailure.message,
                                    })}
                                  </p>
                                  <button
                                    ref={newerRetryButtonRef}
                                    type="button"
                                    data-og-retry-newer=""
                                    className="min-h-11 rounded-og-md border border-og-border px-3 py-2 text-og-fg hover:bg-og-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-og-accent"
                                    aria-disabled={loadingNewer || newerRetryPending}
                                    aria-busy={newerRetryPending}
                                    onClick={() => requestNewer(true)}
                                  >
                                    {newerRetryPending
                                      ? t("messageTimeline.retryingLaterActivity")
                                      : t("messageTimeline.retryLaterActivity")}
                                  </button>
                                </div>
                              ) : null}
                              {hasNewer ? (
                                <div
                                  ref={bottomSentinelRef}
                                  data-og-bottom-sentinel=""
                                  data-og-timeline-chrome=""
                                  aria-hidden="true"
                                  className="h-px w-full"
                                />
                              ) : null}
                            </div>
                          </TimelineBeforeLayout>
                          {floatingControls ? (
                            // Room at the end so the last row scrolls clear of the
                            // controls floating over the bottom edge. Constant, so
                            // nothing moves when they come and go.
                            <div
                              data-og-timeline-floating-room=""
                              data-og-timeline-chrome=""
                              aria-hidden="true"
                              className="h-6.75 w-full"
                            />
                          ) : null}
                        </div>
                        {draftAnnotations && draftAnnotations.length > 0 ? (
                          <LazyPart onLoadFailure="hide">
                            <TimelineAnnotationMarkers
                              rootRef={scrollRef}
                              annotations={draftAnnotations}
                              onSelect={onDraftAnnotationSelect}
                            />
                          </LazyPart>
                        ) : null}

                        <div
                          data-og-timeline-nav="top"
                          className={cn(
                            "pointer-events-none absolute inset-x-0 z-10 flex justify-center",
                            questionNav?.belowHeader ? "top-10 pointer-coarse:top-13" : "top-3",
                          )}
                        >
                          <AnimatePresence>
                            {floatingControls ? null : questionNavButton}
                          </AnimatePresence>
                        </div>
                        <div
                          data-og-timeline-nav="bottom"
                          className={cn(
                            "pointer-events-none absolute inset-x-0 z-10 flex flex-col items-center gap-2",
                            // Above the floating lane, which holds the jump buttons.
                            floatingControls ? "bottom-12.75" : "bottom-3",
                          )}
                        >
                          <AnimatePresence>
                            {loadingNewer ? (
                              <motion.div
                                key="loading-newer"
                                {...NAV_FADE}
                                data-og-loading-newer=""
                                aria-live="polite"
                                className="flex max-w-full justify-center"
                              >
                                <span className={LOADING_CHIP_CLASS}>
                                  <ShimmerText>
                                    {t("messageTimeline.loadingLaterActivity")}
                                  </ShimmerText>
                                </span>
                              </motion.div>
                            ) : null}
                            {floatingControls ? null : jumpToLatestButton}
                          </AnimatePresence>
                        </div>
                        {floatingControls ? (
                          <div
                            // Room for both, filled from the bottom: ↓ keeps its
                            // place when ↑ comes or goes, and empty room lets
                            // touches through to the conversation. 7px up, level
                            // with the floating chips.
                            data-og-timeline-nav="stack"
                            className="pointer-events-none absolute right-3 bottom-1.75 z-10 flex h-19 w-8 flex-col items-center justify-end gap-3"
                          >
                            <AnimatePresence>
                              {questionNavButton}
                              {jumpToLatestButton}
                            </AnimatePresence>
                          </div>
                        ) : null}
                      </div>
                    </TimelineAnnotationSourceRootContext.Provider>
                  </TooltipProvider>
                </EntranceAnimationProvider>
              </TimelineComputeLabelProvider>
            </SeenActivityIdsProvider>
          </LiveNoteFoldContext.Provider>
        </FoldMemoryProvider>
      </LightboxProvider>
    </AllowancePresentationProvider>
  );
  // Agent-authored object links resolve through the host, never the console.
  return (
    <OpenGeniLinkProvider resolveLink={resolveLink} artifactScope={artifactScope}>
      <MessageSenderContext.Provider value={renderMessageSender}>
        <AgentIdentityProvider
          items={resolvedItems}
          resolveSessionTitle={resolveSessionTitle}
          onOpenSession={onOpenSession}
        >
          <ProviderLogoProvider value={resolveProviderLogo}>
            <AgentSignalsContext.Provider value={agentSignals}>
              <LatestAgentMessageContext.Provider value={latestAgentMessageId}>
                <UnloadedStepTurnsContext.Provider value={unloadedStepTurns}>
                  <MessageRepositoriesVisibleContext.Provider value={showMessageRepositories}>
                    <TimelineSkillTitlesProvider value={skillTitles}>
                      {timeline}
                    </TimelineSkillTitlesProvider>
                  </MessageRepositoriesVisibleContext.Provider>
                </UnloadedStepTurnsContext.Provider>
              </LatestAgentMessageContext.Provider>
            </AgentSignalsContext.Provider>
          </ProviderLogoProvider>
        </AgentIdentityProvider>
      </MessageSenderContext.Provider>
    </OpenGeniLinkProvider>
  );
}

/**
 * The session timeline: chat messages with streaming deltas, collapsed
 * activity clusters (reasoning, tool calls, sandbox work), spawned-worker
 * cards, goal markers, and status transitions. Owns stick-to-bottom scrolling
 * with a "jump to latest" affordance when the reader scrolls back.
 */
export function MessageTimeline({
  resolveLink,
  artifactScope,
  renderInteractiveBlock,
  userMessageDisclosureLabels,
  searchTarget,
  focusSequence,
  events,
  items,
  status: _status,
  pause,
  renderMessageActions,
  renderMessageSender,
  renderMessageText,
  onOpenSession,
  resolveSessionTitle,
  onMemoryClick,
  onReconnect,
  renderAuthNeeded,
  renderAllowanceExhausted,
  allowanceExhaustedLabels,
  shouldRenderAuthNeeded,
  resolveProviderLogo,
  toolRegistry = defaultToolRegistry,
  loadRetainedScreenshot,
  loadRetainedArtifact,
  loadVideoArtifactPlayback,
  computeLabel = null,
  genieLoading,
  turnSummary,
  agentSignals: agentSignalsProp,
  autoFollow = true,
  followOwnSend = true,
  showMessageRepositories = false,
  onAnnotate,
  questionNavMinViewportHeight = 0,
  floatingControls = false,
  draftAnnotations,
  onDraftAnnotationSelect,
  hasOlder = false,
  loadingOlder = false,
  onLoadOlder,
  onJumpToStart,
  loadingOldest = false,
  hasNewer = false,
  loadingNewer = false,
  onLoadNewer,
  onJumpToLatest,
  trailingState,
  presentedFailureEventIds,
  emptyState,
  className,
}: MessageTimelineProps) {
  const t = useOpenGeniText();
  const showPurchasePrompts = useShowPurchasePrompts();
  const formatError = useErrorMessage();
  const agentSignals = resolveAgentSignals(agentSignalsProp).turnDetail;
  const source = useTimelineSource({
    renderInteractiveBlock,
    searchTarget,
    events,
    items,
    pause,
    renderMessageText,
    shouldRenderAuthNeeded,
    turnSummary,
    loadingNewer,
    onLoadNewer,
    presentedFailureEventIds,
    t,
    showPurchasePrompts,
    formatError,
    agentSignals,
  });
  const reading = useReadingState({
    source,
    autoFollow,
    questionNavMinViewportHeight,
    floatingControls,
    hasNewer,
  });
  const folds = useLiveFolds({ source, reading, hasOlder, loadingOlder, onLoadOlder });
  const pin = useTimelinePin({ source, reading, folds, autoFollow });
  const input = useReaderInput({
    source,
    reading,
    folds,
    pin,
    userMessageDisclosureLabels,
    searchTarget,
    renderMessageActions,
    onOpenSession,
    onMemoryClick,
    onReconnect,
    renderAuthNeeded,
    resolveProviderLogo,
    toolRegistry,
    loadRetainedScreenshot,
    loadRetainedArtifact,
    loadVideoArtifactPlayback,
    genieLoading,
    turnSummary,
    autoFollow,
  });
  const follow = useTimelineFollow({
    source,
    reading,
    folds,
    pin,
    input,
    focusSequence,
    autoFollow,
    followOwnSend,
    hasOlder,
    loadingOlder,
    onLoadOlder,
    hasNewer,
    onJumpToLatest,
  });
  useTimelineLayout({
    source,
    reading,
    folds,
    pin,
    input,
    follow,
    autoFollow,
    hasOlder,
    loadingOlder,
    onLoadOlder,
    hasNewer,
    loadingNewer,
    onLoadNewer,
  });
  const scroll = useTimelineScroll({ source, reading, pin, follow, autoFollow, hasNewer });
  return (
    <MessageTimelineView
      source={source}
      reading={reading}
      folds={folds}
      pin={pin}
      input={input}
      follow={follow}
      scroll={scroll}
      resolveLink={resolveLink}
      artifactScope={artifactScope}
      renderMessageSender={renderMessageSender}
      onOpenSession={onOpenSession}
      resolveSessionTitle={resolveSessionTitle}
      renderAllowanceExhausted={renderAllowanceExhausted}
      allowanceExhaustedLabels={allowanceExhaustedLabels}
      resolveProviderLogo={resolveProviderLogo}
      computeLabel={computeLabel}
      autoFollow={autoFollow}
      showMessageRepositories={showMessageRepositories}
      onAnnotate={onAnnotate}
      floatingControls={floatingControls}
      draftAnnotations={draftAnnotations}
      onDraftAnnotationSelect={onDraftAnnotationSelect}
      hasOlder={hasOlder}
      loadingOlder={loadingOlder}
      onJumpToStart={onJumpToStart}
      loadingOldest={loadingOldest}
      hasNewer={hasNewer}
      loadingNewer={loadingNewer}
      trailingState={trailingState}
      emptyState={emptyState}
      className={className}
      t={t}
      agentSignals={agentSignals}
    />
  );
}

type KeyedTimelineGroup = {
  group: TimelineGroup;
  key: string;
  entranceEnabled: boolean;
  /** The key this row was mounted under before it changed place this commit. */
  previousKey?: string;
};

function timelineGroupsRenderEqual(previous: TimelineGroup, next: TimelineGroup): boolean {
  try {
    return dequal(previous, next);
  } catch {
    // Consumer-owned `unknown` payloads may be proxies/getters. Equality is an
    // optimization only; a hostile comparator surface must fall back to the
    // authoritative new group rather than taking down the timeline render.
    return false;
  }
}

/**
 * Projection can legitimately change a group's content-derived key while
 * retaining its existing rows. The common pagination case is an older activity
 * item merging into the first activity group; live appends grow the same group
 * from the other side. Match the new authoritative groups to the previous
 * committed groups by their durable item IDs so both the React key and the
 * progressive-window anchor survive either change.
 */
function useStableTimelineGroupKeys(
  allGroups: TimelineGroup[],
  entranceEnabled: boolean,
  foldMemory: ReadonlyMap<string, FoldRestingState>,
): KeyedTimelineGroup[] {
  const previousRef = useRef<KeyedTimelineGroup[]>([]);
  const keyedGroups = useMemo(() => {
    const previousByItemId = new Map<string, KeyedTimelineGroup>();
    for (const previous of previousRef.current) {
      for (const itemId of timelineGroupItemIds(previous.group)) {
        // A live progress note is both its own row and listed in its work
        // history. Its own row owns the id, so the note keeps its identity.
        if (previous.group.kind === "item" || !previousByItemId.has(itemId)) {
          previousByItemId.set(itemId, previous);
        }
      }
    }

    // A row with no items yet (a text-only turn's work row) can only be
    // matched by its group id, so a key it took when it moved stays put.
    const previousEmptyById = new Map<string, KeyedTimelineGroup>();
    for (const previous of previousRef.current) {
      if (previous.group.kind !== "item" && timelineGroupItemIds(previous.group).length === 0) {
        previousEmptyById.set(timelineGroupKey(previous.group), previous);
      }
    }

    const usedKeys = new Set<string>();
    const keyed = allGroups.map((group, index) => {
      const itemIds = timelineGroupItemIds(group);
      let retainedGroup: KeyedTimelineGroup | undefined;
      const sameRow =
        itemIds.length === 0 ? previousEmptyById.get(timelineGroupKey(group)) : undefined;
      if (sameRow?.group.kind === group.kind && !usedKeys.has(sameRow.key)) retainedGroup = sameRow;
      for (const itemId of itemIds) {
        const previous = previousByItemId.get(itemId);
        // Retain only same-kind matches. Activity → turn wrap must NOT keep the
        // activity chip's React key: that reused a collapsed TurnSummary and
        // skipped the settle beat (insta-collapse / content flash).
        const startupCompletion =
          previous?.group.kind === "activity" &&
          previous.group.items.every(
            (item) =>
              item.kind === "startup-phase" || (item.kind === "reasoning" && !item.text.trim()),
          ) &&
          group.kind === "turn" &&
          group.outcome === "complete" &&
          group.groups.every(
            (child) =>
              child.kind === "activity" &&
              child.items.every((item) => item.kind === "startup-phase"),
          );
        if (
          previous &&
          (previous.group.kind === group.kind || startupCompletion) &&
          !usedKeys.has(previous.key)
        ) {
          retainedGroup = previous;
          break;
        }
      }

      const canonicalKey = timelineGroupKey(group);
      let key = retainedGroup?.key ?? canonicalKey;
      let collision = 0;
      while (usedKeys.has(key)) {
        key = `${canonicalKey}:${index}:${collision}`;
        collision += 1;
      }
      usedKeys.add(key);
      return {
        group:
          retainedGroup && timelineGroupsRenderEqual(retainedGroup.group, group)
            ? retainedGroup.group
            : group,
        key,
        entranceEnabled: retainedGroup?.entranceEnabled ?? entranceEnabled,
      };
    });
    // foldMemory is one mutable map for the timeline's life; it and the
    // reader's focus and selection are read when the groups change, which is
    // the commit that can relocate a row.
    return remountRelocatedSummaries(keyed, previousRef.current, (entry) =>
      summaryInUse(entry, foldMemory),
    );
  }, [allGroups, entranceEnabled, foldMemory]);

  useLayoutEffect(() => {
    previousRef.current = keyedGroups;
  }, [keyedGroups]);

  return keyedGroups;
}

/** The reader opened this row by hand, or their keyboard focus or selection is in it. */
function summaryInUse(
  entry: KeyedTimelineGroup,
  foldMemory: ReadonlyMap<string, FoldRestingState>,
): boolean {
  if (entry.group.kind !== "item" && foldMemory.get(entry.group.id) === "open") return true;
  if (typeof document === "undefined") return false;
  const selection = document.getSelection();
  const nodes = [
    keyboardFocus(document.activeElement),
    selection && !selection.isCollapsed ? selection.anchorNode : null,
    selection && !selection.isCollapsed ? selection.focusNode : null,
  ];
  return nodes.some((node) => {
    const element = node instanceof Element ? node : node?.parentElement;
    return element?.closest("[data-og-group-key]")?.getAttribute("data-og-group-key") === entry.key;
  });
}

/** Focus a keyboard reader placed; a mouse click on a header is not a place to keep. */
function keyboardFocus(element: Element | null): Element | null {
  try {
    return element?.matches(":focus-visible") ? element : null;
  } catch {
    return element;
  }
}

/**
 * When a turn settles, its work row moves from after the turn's prose to
 * before its answer. If the row kept its key, React would keep the row where
 * it is and move every answer group past it instead: a moved iframe reloads
 * with a new window, media pauses, and focus and selection are lost. A summary
 * row (activity or turn) that changes place relative to the messages already
 * on screen is therefore mounted afresh at its new place, and the messages
 * never move. Its open/closed state lives in fold memory, keyed by group id.
 * Only a row the reader is using keeps its node.
 */
function remountRelocatedSummaries(
  keyed: KeyedTimelineGroup[],
  previous: KeyedTimelineGroup[],
  inUse: (entry: KeyedTimelineGroup) => boolean,
): KeyedTimelineGroup[] {
  // Streaming appends or updates rows in place: nothing changed place.
  if (previous.every((entry, index) => keyed[index]?.key === entry.key)) return keyed;
  const previousIndex = new Map(previous.map((entry, index) => [entry.key, index]));
  // Previous positions of the messages that stay on screen, as running bounds:
  // the latest one above each row and the earliest one below it.
  const from = keyed.map((entry) => previousIndex.get(entry.key));
  const isMessage = (index: number) => keyed[index]!.group.kind === "item";
  const latestAbove: number[] = [];
  let latest = -1;
  for (let index = 0; index < keyed.length; index++) {
    latestAbove.push(latest);
    if (isMessage(index) && from[index] !== undefined) latest = Math.max(latest, from[index]!);
  }
  const earliestBelow: number[] = Array.from({ length: keyed.length });
  let earliest = Number.POSITIVE_INFINITY;
  for (let index = keyed.length - 1; index >= 0; index--) {
    earliestBelow[index] = earliest;
    if (isMessage(index) && from[index] !== undefined) earliest = Math.min(earliest, from[index]!);
  }
  let taken: Set<string> | undefined;
  return keyed.map((entry, index) => {
    const at = from[index];
    if (
      at === undefined ||
      isMessage(index) ||
      (latestAbove[index]! < at && earliestBelow[index]! > at) ||
      inUse(entry)
    ) {
      return entry;
    }
    taken ??= new Set([...previous, ...keyed].map((other) => other.key));
    const base = timelineGroupKey(entry.group);
    let key = `${base}:moved`;
    for (let generation = 1; taken.has(key); generation++) key = `${base}:moved:${generation}`;
    taken.add(key);
    // Not new content: no entrance animation where it already was on screen.
    return { ...entry, key, previousKey: entry.key, entranceEnabled: false };
  });
}

function requestFrame(callback: FrameRequestCallback): number {
  if (typeof requestAnimationFrame === "function") {
    return requestAnimationFrame(callback);
  }
  return window.setTimeout(() => callback(performance.now()), 16);
}

function cancelFrame(id: number): void {
  if (typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(id);
    return;
  }
  window.clearTimeout(id);
}

type TimelineGroupRenderBoundaryProps = {
  children: ReactNode;
  resetKeys: readonly unknown[];
};

type TimelineGroupRenderBoundaryState = {
  failed: boolean;
  /** The item's code failed to download; only a reload helps. */
  notLoaded: boolean;
  resetKeys: readonly unknown[];
};

function timelineRenderResetKeysChanged(
  previous: readonly unknown[],
  next: readonly unknown[],
): boolean {
  return (
    previous.length !== next.length || previous.some((key, index) => !Object.is(key, next[index]))
  );
}

/**
 * A malformed historical payload or consumer renderer must not take down the
 * entire conversation. Keep the boundary outside the row component so React
 * can replace an invalid element type (error #130) with a bounded fallback.
 */
function TimelineGroupRenderError() {
  const t = useOpenGeniText();
  return (
    <div
      data-testid="timeline-group-render-error"
      role="status"
      className="flex items-start gap-2 rounded-og-lg border border-og-border bg-og-surface-2 px-3 py-2 text-og-menu text-og-fg-muted"
    >
      <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <div>
        <p className="font-medium text-og-fg">{t("messageTimeline.timelineItemUnavailable")}</p>
        <p>{t("messageTimeline.timelineItemUnavailableDetail")}</p>
      </div>
    </div>
  );
}

class TimelineGroupRenderBoundary extends Component<
  TimelineGroupRenderBoundaryProps,
  TimelineGroupRenderBoundaryState
> {
  state: TimelineGroupRenderBoundaryState = {
    failed: false,
    notLoaded: false,
    resetKeys: this.props.resetKeys,
  };

  static getDerivedStateFromError(error: unknown): Partial<TimelineGroupRenderBoundaryState> {
    return { failed: true, notLoaded: isChunkLoadError(error) };
  }

  static getDerivedStateFromProps(
    props: TimelineGroupRenderBoundaryProps,
    state: TimelineGroupRenderBoundaryState,
  ): Partial<TimelineGroupRenderBoundaryState> | null {
    if (timelineRenderResetKeysChanged(state.resetKeys, props.resetKeys)) {
      return { failed: false, notLoaded: false, resetKeys: props.resetKeys };
    }
    return null;
  }

  render(): ReactNode {
    if (this.state.failed) {
      return this.state.notLoaded ? <LoadFailureNotice /> : <TimelineGroupRenderError />;
    }
    return this.props.children;
  }
}

type TimelineGroupEntryProps = {
  groupKey: string;
  group: TimelineGroup;
  nextGroup?: TimelineGroup | undefined;
  startupDismissed: boolean;
  entranceEnabled: boolean;
  liveEntranceEnabled?: boolean | undefined;
  /**
   * Present for a live progress note: true while its turn's work disclosure is
   * open (the note then reads inside it), false while it reads here.
   */
  noteFolded?: boolean | undefined;
  context: TimelineGroupEntryContext;
};

type TimelineGroupEntryContext = {
  userMessageDisclosureContext: UserMessageDisclosureContextValue;
  behavior: TimelineGroupBehaviorProps;
};

type TimelineGroupBehaviorProps = {
  renderMessageActions: MessageTimelineProps["renderMessageActions"];
  renderMessageText:
    | ((text: string, item: AgentMessageItem | UserMessageItem) => ReactNode)
    | undefined;
  onOpenSession: MessageTimelineProps["onOpenSession"];
  onMemoryClick: MessageTimelineProps["onMemoryClick"];
  onReconnect: MessageTimelineProps["onReconnect"];
  renderAuthNeeded: MessageTimelineProps["renderAuthNeeded"];
  resolveProviderLogo: MessageTimelineProps["resolveProviderLogo"];
  toolRegistry: ToolRegistry;
  loadRetainedScreenshot: MessageTimelineProps["loadRetainedScreenshot"];
  loadRetainedArtifact: MessageTimelineProps["loadRetainedArtifact"];
  loadVideoArtifactPlayback: MessageTimelineProps["loadVideoArtifactPlayback"];
  genieLoading: MessageTimelineProps["genieLoading"];
  turnSummary: MessageTimelineProps["turnSummary"];
};

/**
 * Keep the complete settled-row shell behind one shallow memo boundary. A
 * prepend still reconciles the keyed list, but render-equivalent suffix groups
 * skip their providers, error boundaries, disclosure wrappers, and row trees.
 */
const TimelineGroupEntry = memo(function TimelineGroupEntry({
  groupKey,
  group,
  nextGroup,
  startupDismissed,
  entranceEnabled,
  liveEntranceEnabled,
  noteFolded,
  context,
}: TimelineGroupEntryProps) {
  const reducedMotion = useReducedMotion();
  const { behavior, userMessageDisclosureContext } = context;
  const contextCompactionCount =
    group.kind === "turn"
      ? (group.contextCompactionCount ?? 0)
      : group.kind === "activity" &&
          nextGroup?.kind === "item" &&
          nextGroup.item.kind === "context-compaction" &&
          nextGroup.item.phase === "compacted"
        ? 1
        : 0;
  const content = (
    <ActivityNoteTextContext.Provider value={behavior.renderMessageText ?? null}>
      <TimelineGroupView
        {...behavior}
        group={group}
        foldLiveCluster={isAgentProgress(nextGroup)}
        startupDismissed={startupDismissed}
        trailingAgentText={trailingAgentTextAfterTurn(group, nextGroup)}
        contextCompactionCount={contextCompactionCount > 0 ? contextCompactionCount : undefined}
      />
    </ActivityNoteTextContext.Provider>
  );
  return (
    <GenieLoadingOptionsContext.Provider value={behavior.genieLoading}>
      <div
        data-og-timeline-group-anchor=""
        data-og-group-key={groupKey}
        data-og-prompt={
          group.kind === "item" && group.item.kind === "user-message" ? "" : undefined
        }
        tabIndex={group.kind === "item" && group.item.kind === "user-message" ? -1 : undefined}
        // A live progress note reads inside its open work row instead; folded,
        // it takes no space and also gives back the list's gap-5 above it.
        data-og-live-note={noteFolded === undefined ? undefined : noteFolded ? "folded" : "shown"}
        data-og-live-note-id={
          noteFolded !== undefined && group.kind === "item" ? group.item.id : undefined
        }
        aria-hidden={noteFolded || undefined}
        {...inertProps(noteFolded)}
        className={
          noteFolded ? "-mt-5 h-0 overflow-hidden opacity-0 [overflow-anchor:none]" : undefined
        }
      >
        <EntranceAnimationProvider value={entranceEnabled} liveValue={liveEntranceEnabled}>
          <TimelineGroupRenderBoundary resetKeys={[group, behavior]}>
            <UserMessageDisclosureProvider value={userMessageDisclosureContext}>
              {/* Item groups never switch the preparation/content key. Keep their
                  DOM shell without mounting inert presence and motion lifecycles
                  for every historical message in a prepend. */}
              {group.kind === "item" ? (
                <div>{content}</div>
              ) : (
                <AnimatePresence initial={false}>
                  <motion.div
                    key={
                      !startupDismissed &&
                      group.kind === "activity" &&
                      !group.work &&
                      group.items.every(
                        (item) =>
                          item.kind === "startup-phase" ||
                          (item.kind === "reasoning" && !item.text.trim()),
                      )
                        ? "preparation"
                        : "content"
                    }
                    initial={false}
                    exit={{ opacity: 0, height: 0 }}
                    transition={{ duration: reducedMotion ? 0 : 0.2 }}
                  >
                    {content}
                  </motion.div>
                </AnimatePresence>
              )}
            </UserMessageDisclosureProvider>
          </TimelineGroupRenderBoundary>
        </EntranceAnimationProvider>
      </div>
    </GenieLoadingOptionsContext.Provider>
  );
});

// The full loaded window stays mounted, so settled history rows must be cheap
// on every commit: the stable-key projection reuses render-equivalent group
// objects, so memo skips them. Changed projection content receives a new group
// object, and behavior/callback changes are separate props, so ordinary
// streaming and host updates still invalidate immediately.
const TimelineGroupView = memo(function TimelineGroupView({
  group,
  renderMessageActions,
  renderMessageText,
  onOpenSession,
  onMemoryClick,
  onReconnect,
  renderAuthNeeded,
  resolveProviderLogo,
  toolRegistry,
  loadRetainedScreenshot,
  loadRetainedArtifact,
  loadVideoArtifactPlayback,
  turnSummary,
  insideTurn = false,
  nestClusterChips = false,
  foldLiveCluster = false,
  startupDismissed = false,
  trailingAgentText,
  contextCompactionCount,
}: {
  group: TimelineGroup;
  renderMessageActions?: ((item: AgentMessageItem | UserMessageItem) => ReactNode) | undefined;
  renderMessageText?:
    | ((text: string, item: AgentMessageItem | UserMessageItem) => ReactNode)
    | undefined;
  onOpenSession?: ((sessionId: string) => void) | undefined;
  onMemoryClick?: ((memoryId: string) => void) | undefined;
  onReconnect?: AuthNeededRecoveryHandler | undefined;
  /** Host-owned inline connection setup. Return undefined to use the default recovery card. */
  renderAuthNeeded?: ((item: AuthNeededItem) => ReactNode | undefined) | undefined;
  resolveProviderLogo?: ((providerDomain: string) => string | null | undefined) | undefined;
  toolRegistry: ToolRegistry;
  loadRetainedScreenshot?: RetainedScreenshotLoader | undefined;
  loadRetainedArtifact?: RetainedArtifactLoader | undefined;
  loadVideoArtifactPlayback?: VideoArtifactPlaybackLoader | undefined;
  turnSummary?: TurnSummaryOptions | undefined;
  /** A completed cluster of a still-RUNNING turn (not the live tail) folds
      behind a neutral chip — the one place activity without an outcome still
      folds, bounding the DOM of days-long autonomous turns. */
  foldLiveCluster?: boolean;
  startupDismissed?: boolean;
  /** Rendering inside an expanded turn group: the outer chip already owns the
      failure surface, so nested chips stay tinted but quiet (no repeated
      failure text, no auto-open) — one loud error, N calm sub-expands. */
  insideTurn?: boolean;
  /**
   * Parent turn has ≥2 foldable activity clusters. Only then do we wrap settled
   * clusters in nested chips — a single cluster under "N steps" is redundant.
   * During outer settle chrome, nested chips stay force-open (structure kept,
   * height stable) instead of flat-mapping to bare rails.
   */
  nestClusterChips?: boolean;
  /**
   * Final agent answer extracted as a sibling after a settled turn — folded
   * into "Copy turn" so the chip copies the whole assistant reply, not only
   * mid-turn narration still inside the fold.
   */
  trailingAgentText?: string | undefined;
  /** Secondary chip facet when this fold sits next to a compaction landmark. */
  contextCompactionCount?: number | undefined;
}) {
  const t = useOpenGeniText();
  const startupDetails = useStartupDetails();
  const enter = useEntranceAnimation();
  const settleChrome = useTurnSettleOpen();
  // Without agent signals a turn row is only its status ("Working · 8s").
  const agentSignals = useContext(AgentSignalsContext);
  const unloadedStepTurns = useContext(UnloadedStepTurnsContext);
  const rowFacets = agentSignals ? turnSummary?.facets : STATUS_ONLY_FACETS;
  const previousSingleActivity = useRef<ActivityItem | undefined>(undefined);
  useLayoutEffect(() => {
    const work =
      group.kind === "activity" ? group.items.filter((item) => item.kind !== "startup-phase") : [];
    previousSingleActivity.current = work.length === 1 ? work[0] : undefined;
  }, [group]);
  const foldMemory = useFoldMemory();
  const reportLiveFold = useContext(LiveNoteFoldContext);
  // Settled (or live-fold) activity clusters get a chip. Inside an expanded
  // turn that is the second layer — quiet nested chips under the outer turn
  // summary when contiguous activity naturally clusters (≥2 only).
  const containsPresentedImage = timelineGroupContainsPresentedImage(group);
  const hasRememberedImageFold =
    group.kind === "activity" && containsPresentedImage && foldMemory?.has(group.id);
  // Primary images stay visible through live narration and the turn wrap.
  // Manual collapse still belongs to TurnSummary's existing fold memory.
  const activityShouldFold =
    group.kind === "activity" &&
    !containsPresentedImage &&
    !!(group.outcome || (foldLiveCluster && clusterIsSettled(group)));
  // Latch live→folded so a top-level shell that was already mounted open can
  // start the settle beat without remounting bare rail → wrapper.
  const liveActivitySettle = useLiveSettleFold(activityShouldFold && !insideTurn);
  const turnDefaultOpen =
    !insideTurn &&
    group.kind === "turn" &&
    (group.outcome === "failed" ||
      timelineGroupContainsAuthNeeded(group) ||
      containsPresentedImage);
  // activity-* → turn-* remount: carry resting state so settleFold does not
  // re-open a chip the reader already watched collapse.
  if (group.kind === "turn" && foldMemory && !insideTurn) {
    inheritFoldRestingState(
      foldMemory,
      group.id,
      group.groups.flatMap((child) => (child.kind === "activity" ? [child.id] : [])),
    );
  }
  const settleFold =
    !turnSummary?.rolling &&
    (group.kind === "turn" ? !!(enter && !insideTurn && !turnDefaultOpen) : liveActivitySettle);
  switch (group.kind) {
    case "activity":
      if (group.work) {
        if (!agentSignals && readableWorkIsEmpty(group)) return null;
        const preparing = isPreparingWork(group, { startupDetails, startupDismissed });
        if (preparing) {
          // Preparation is primary, never hidden in an activity disclosure.
          // Keep work.startedAt unchanged for the handoff and settled duration.
          return (
            <ActivityRail
              items={group.items}
              startupActive
              bare
              toolRegistry={toolRegistry}
              onOpenSession={onOpenSession}
              onMemoryClick={onMemoryClick}
              loadRetainedScreenshot={loadRetainedScreenshot}
              loadRetainedArtifact={loadRetainedArtifact}
            />
          );
        }
        const workStatus = readableWorkStatus(t, { ...group, work: group.work });
        const status: TurnSummaryStatus =
          workStatus.kind === "working"
            ? {
                ...workStatus,
                preview:
                  agentSignals && readableWorkShowsPreview(group) ? (
                    <RollingActivity
                      items={group.items}
                      toolRegistry={toolRegistry}
                      showCount={false}
                    />
                  ) : undefined,
              }
            : workStatus.kind === "waiting"
              ? {
                  kind: "waiting",
                  label: workStatus.label,
                  waitingOn: workStatus.waitingOn,
                  since: workStatus.since,
                  // One quiet line under the row saying what the wait needs,
                  // kept visible when the work is expanded; never a second
                  // warning banner.
                  guidance: workStatus.detail ? (
                    <span
                      data-og-exchange-wait-detail=""
                      className="block text-og-sm text-og-fg-subtle"
                    >
                      {workStatus.detail}
                    </span>
                  ) : undefined,
                }
              : group.work.cycles?.summary
                ? {
                    ...workStatus,
                    // Folded quiet cycles say what the agent is waiting on.
                    preview: (
                      <p
                        data-og-cycles-summary=""
                        className="truncate text-og-sm text-og-fg-subtle"
                        title={group.work.cycles.summary}
                      >
                        {group.work.cycles.summary}
                      </p>
                    ),
                  }
                : workStatus;
        return (
          // Marks this work row for the live-note fold (list keys can be carried
          // over from an earlier row, so they are not the work id).
          <div className="contents" data-og-work-id={group.id}>
            <TurnSummary
              key="work"
              items={group.items}
              bare={insideTurn || undefined}
              status={status}
              // A wait before any visible work has nothing to reveal.
              expandable={readableWorkHasDetails(
                { ...group, work: group.work },
                { startupDetails },
              )}
              outcome={group.outcome}
              stopped={group.stopped === true}
              failureText={group.failureText}
              failureDetail={group.failureDetail}
              foldKey={group.id}
              defaultOpen={readableWorkDefaultOpen(group)}
              unloadedSteps={!!group.work.steps && group.work.steps.state !== "complete"}
              facets={rowFacets}
              renderLiveMark={turnSummary?.renderLiveMark}
              contextCompactionCount={compactedLandmarkCount(group.work.details)}
              onOpenStateChange={
                group.work.liveNoteIds?.length && reportLiveFold
                  ? (open) => reportLiveFold(group.id, open)
                  : undefined
              }
            >
              <TurnRailFrame compact>
                {group.work.steps ? (
                  <TurnStepsLoader
                    steps={group.work.steps}
                    autoLoad={!readableWorkDefaultOpen(group)}
                  />
                ) : null}
                {renderFoldedGroups(
                  group.work.details,
                  {
                    renderMessageActions,
                    renderMessageText,
                    onOpenSession,
                    onMemoryClick,
                    onReconnect,
                    renderAuthNeeded,
                    resolveProviderLogo,
                    toolRegistry,
                    loadRetainedScreenshot,
                    loadRetainedArtifact,
                    loadVideoArtifactPlayback,
                    turnSummary,
                  },
                  true,
                )}
              </TurnRailFrame>
            </TurnSummary>
          </div>
        );
      }
      // Preparation is one quiet surface, not a fold with eight technical steps.
      // A later turn of the same exchange keeps its status row instead.
      if (
        !startupDetails &&
        !insideTurn &&
        !group.outcome &&
        group.items.every(
          (item) =>
            item.kind === "startup-phase" || (item.kind === "reasoning" && !item.text.trim()),
        )
      ) {
        return (
          <ActivityRail
            items={group.items}
            startupActive={!startupDismissed && !foldLiveCluster}
            bare
            toolRegistry={toolRegistry}
            onOpenSession={onOpenSession}
            onMemoryClick={onMemoryClick}
            loadRetainedScreenshot={loadRetainedScreenshot}
            loadRetainedArtifact={loadRetainedArtifact}
          />
        );
      }
      if (
        turnSummary?.rolling &&
        insideTurn &&
        !startupDetails &&
        !hasRememberedImageFold &&
        group.items.filter((item) => item.kind !== "startup-phase").length === 1
      ) {
        return (
          <ActivityRail
            items={group.items}
            startupActive={false}
            bare
            toolRegistry={toolRegistry}
            onOpenSession={onOpenSession}
            onMemoryClick={onMemoryClick}
            loadRetainedScreenshot={loadRetainedScreenshot}
            loadRetainedArtifact={loadRetainedArtifact}
          />
        );
      }
      if (insideTurn) {
        // Nested chips whenever the parent has ≥2 clusters. During outer settle
        // chrome they stay force-open so structure is visible and height stays
        // stable through collapse — never flat-map to bare rails (that flash
        // was the "inner steps vanish then reappear nested" bug). Key flips
        // when chrome clears so they remount closed inside the already-hidden
        // parent (safe; mid-collapse remount of closed chips was the snap).
        // foldKey memory overrides the force-open: a cluster that already
        // settled closed pre-wrap was showing as a CHIP, so mounting it closed
        // is both the stable height and the honest state — force-opening it
        // was the "already-collapsed cluster auto-expands at the end" reopen.
        const visibleActivity = group.items.filter((item) => item.kind !== "startup-phase");
        const singleThought =
          !startupDetails &&
          visibleActivity.length === 1 &&
          visibleActivity[0]?.kind === "reasoning";
        // Untouched images stay primary output, but a reader-owned image fold
        // must keep its shell across a multi-cluster wrap. A bare rail would
        // bypass the remembered choice; retaining either state also lets the
        // reader reopen and close the same chip after settlement.
        const useNestedChip =
          nestClusterChips && (activityShouldFold || hasRememberedImageFold) && !singleThought;
        if (!useNestedChip) {
          return (
            <ActivityRail
              items={group.items}
              {...(startupDismissed ? { startupActive: false } : {})}
              onOpenSession={onOpenSession}
              onMemoryClick={onMemoryClick}
              toolRegistry={toolRegistry}
              loadRetainedScreenshot={loadRetainedScreenshot}
              loadRetainedArtifact={loadRetainedArtifact}
              bare
            />
          );
        }
        return (
          <TurnSummary
            key={settleChrome ? "settle" : "rest"}
            items={group.items}
            outcome={group.outcome}
            stopped={group.stopped === true}
            failureText={undefined}
            bare
            defaultOpen={settleChrome ? true : undefined}
            foldKey={group.id}
            facets={rowFacets}
            unloadedSteps={activityHasUnloadedSteps(group.items, unloadedStepTurns)}
            contextCompactionCount={contextCompactionCount}
          >
            <ActivityRail
              items={group.items}
              onOpenSession={onOpenSession}
              onMemoryClick={onMemoryClick}
              toolRegistry={toolRegistry}
              loadRetainedScreenshot={loadRetainedScreenshot}
              loadRetainedArtifact={loadRetainedArtifact}
              bare
            />
          </TurnSummary>
        );
      }
      // Always the same TurnSummary shell while live so mid-turn fold only
      // flips settleFold (collapse) instead of remounting bare rail → wrapper.
      return (
        <TurnSummary
          // Apply the primary-output default when a rolling activity first
          // produces an image; the stable foldKey still preserves user choices.
          key={containsPresentedImage ? "primary-image" : "activity"}
          items={group.items}
          outcome={group.outcome}
          stopped={group.stopped === true}
          failureText={group.failureText}
          failureDetail={group.failureDetail}
          defaultOpen={
            group.outcome === "failed" ||
            containsPresentedImage ||
            (!turnSummary?.rolling && !activityShouldFold)
              ? true
              : undefined
          }
          liveHeader={
            turnSummary?.rolling &&
            agentSignals &&
            !containsPresentedImage &&
            !group.outcome &&
            !foldLiveCluster ? (
              <RollingActivity
                items={group.items}
                toolRegistry={toolRegistry}
                previousItem={previousSingleActivity.current}
              />
            ) : undefined
          }
          foldKey={group.id}
          facets={rowFacets}
          settleFold={settleFold}
          unloadedSteps={activityHasUnloadedSteps(group.items, unloadedStepTurns)}
          contextCompactionCount={contextCompactionCount}
        >
          <FoldBody>
            <TurnRailFrame>
              <ActivityRail
                items={group.items}
                onOpenSession={onOpenSession}
                onMemoryClick={onMemoryClick}
                toolRegistry={toolRegistry}
                loadRetainedScreenshot={loadRetainedScreenshot}
                loadRetainedArtifact={loadRetainedArtifact}
                bare
              />
            </TurnRailFrame>
          </FoldBody>
        </TurnSummary>
      );
    case "turn": {
      const activityItems = flattenActivityItems(group.groups);
      if (
        !startupDetails &&
        group.outcome === "complete" &&
        group.groups.every(
          (child) =>
            child.kind === "activity" &&
            child.items.every(
              (item) => item.kind === "startup-phase" && item.status === "complete",
            ),
        )
      )
        return <ActivityRail items={activityItems} startupActive={false} bare />;
      const turnCopyText = collectTurnCopyText(group.groups, trailingAgentText);
      const body = renderFoldedGroups(group.groups, {
        renderMessageActions,
        renderMessageText,
        onOpenSession,
        onMemoryClick,
        onReconnect,
        renderAuthNeeded,
        resolveProviderLogo,
        toolRegistry,
        loadRetainedScreenshot,
        loadRetainedArtifact,
        loadVideoArtifactPlayback,
        turnSummary,
      });
      const durationMs = durationBetween(group.startedAt, group.endedAt);
      return (
        <TurnSummary
          items={activityItems}
          outcome={group.outcome}
          stopped={group.stopped === true}
          failureText={insideTurn ? undefined : group.failureText}
          failureDetail={insideTurn ? undefined : group.failureDetail}
          durationMs={durationMs}
          defaultOpen={turnDefaultOpen ? true : undefined}
          bare={insideTurn}
          foldKey={group.id}
          facets={rowFacets}
          settleFold={settleFold}
          copyText={insideTurn ? undefined : turnCopyText}
          unloadedSteps={turnGroupHasUnloadedSteps(group, unloadedStepTurns)}
          contextCompactionCount={contextCompactionCount ?? group.contextCompactionCount}
        >
          <FoldBody>
            {insideTurn ? (
              // A nested turn is already on an ancestor rail — its body just stacks
              // flush (the bare-node body already indents it), so no second rule.
              <div className="flex flex-col gap-4">{body}</div>
            ) : (
              <TurnRailFrame>{body}</TurnRailFrame>
            )}
          </FoldBody>
        </TurnSummary>
      );
    }
    case "item":
      return (
        <TimelineRow
          item={group.item}
          renderMessageActions={renderMessageActions}
          renderMessageText={renderMessageText}
          onReconnect={onReconnect}
          renderAuthNeeded={renderAuthNeeded}
          resolveProviderLogo={resolveProviderLogo}
          onOpenSession={onOpenSession}
          loadVideoArtifactPlayback={loadVideoArtifactPlayback}
        />
      );
  }
});

type FoldedGroupBehavior = {
  renderMessageActions?: ((item: AgentMessageItem | UserMessageItem) => ReactNode) | undefined;
  renderMessageText?:
    | ((text: string, item: AgentMessageItem | UserMessageItem) => ReactNode)
    | undefined;
  onOpenSession?: ((sessionId: string) => void) | undefined;
  onMemoryClick?: ((memoryId: string) => void) | undefined;
  onReconnect?: AuthNeededRecoveryHandler | undefined;
  renderAuthNeeded?: ((item: AuthNeededItem) => ReactNode | undefined) | undefined;
  resolveProviderLogo?: ((providerDomain: string) => string | null | undefined) | undefined;
  toolRegistry: ToolRegistry;
  loadRetainedScreenshot?: RetainedScreenshotLoader | undefined;
  loadRetainedArtifact?: RetainedArtifactLoader | undefined;
  loadVideoArtifactPlayback?: VideoArtifactPlaybackLoader | undefined;
  turnSummary?: TurnSummaryOptions | undefined;
};

/**
 * A search hit inside a nested work row opens that row only. The reveal key
 * is provided per top-level group, so without narrowing every nested row of
 * a folded quiet-cycle run would open at once.
 */
function NestedSearchReveal({ group, children }: { group: TimelineGroup; children: ReactNode }) {
  const revealKey = useContext(TimelineSearchRevealContext);
  const itemId = useMemo(() => {
    if (!revealKey) return null;
    try {
      const [id] = JSON.parse(revealKey) as unknown[];
      return typeof id === "string" ? id : null;
    } catch {
      return null;
    }
  }, [revealKey]);
  const value = itemId && timelineGroupItemIds(group).includes(itemId) ? revealKey : null;
  return (
    <TimelineSearchRevealContext.Provider value={value}>
      {children}
    </TimelineSearchRevealContext.Provider>
  );
}

/** Rows in a turn's work details that stack like tool steps, without a gap. */
function isWorkRow(group: TimelineGroup | undefined): boolean {
  return (
    group?.kind === "activity" || (group?.kind === "item" && isAgentWorkHumanInput(group.item))
  );
}

function renderFoldedGroups(
  groups: readonly TimelineGroup[],
  behavior: FoldedGroupBehavior,
  readableWork = false,
) {
  // Second-layer chips only when there are natural multi-cluster seams:
  // otherwise the outer turn chip alone is enough ("N steps" wrapping one
  // more "N steps" was the redundant double fold).
  const nestClusters = foldableActivityClusterCount(groups) >= 2;
  return groups.map((child, index) => (
    <TimelineGroupRenderBoundary
      key={timelineGroupKey(child)}
      resetKeys={[
        child,
        behavior.renderMessageActions,
        behavior.renderMessageText,
        behavior.onOpenSession,
        behavior.onMemoryClick,
        behavior.onReconnect,
        behavior.renderAuthNeeded,
        behavior.resolveProviderLogo,
        behavior.toolRegistry,
        behavior.loadRetainedScreenshot,
        behavior.loadRetainedArtifact,
        behavior.loadVideoArtifactPlayback,
        behavior.turnSummary,
      ]}
    >
      {readableWork ? (
        <div
          className={
            index > 0 && !(isWorkRow(child) && isWorkRow(groups[index - 1])) ? "mt-3" : undefined
          }
        >
          <NestedSearchReveal group={child}>
            <TimelineGroupView {...behavior} group={child} insideTurn startupDismissed />
          </NestedSearchReveal>
        </div>
      ) : (
        <TimelineGroupView {...behavior} group={child} insideTurn nestClusterChips={nestClusters} />
      )}
    </TimelineGroupRenderBoundary>
  ));
}

/**
 * Body under a turn/activity chip. Remount flashes are gated by the timeline
 * seen-activity-id map (not by killing entrance): FoldBody used to force
 * entrance off, which made every live tool pop with no fade.
 */
function FoldBody({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

/** Stable left rule for turn/activity bodies — always present so settle wrap
    never inserts or removes the rail chrome. */
function TurnRailFrame({ children, compact = false }: { children: ReactNode; compact?: boolean }) {
  return (
    <div
      className={cn(
        "flex flex-col border-l-2 border-og-border pl-3 sm:pl-4",
        compact ? "gap-0.5" : "gap-4",
      )}
    >
      {children}
    </div>
  );
}

/**
 * True once THIS component instance has seen its group transition from
 * unfolded to folded — i.e. the reader watched the rows live and the fold is
 * new information worth choreographing. Latched: TurnSummary captures the flag
 * at its own mount (the flip render), so later prop churn is inert. History
 * that mounts already folded initializes folded and never latches.
 */
function useLiveSettleFold(folded: boolean): boolean {
  const previousFoldedRef = useRef(folded);
  const latchedRef = useRef(false);
  if (!previousFoldedRef.current && folded) {
    latchedRef.current = true;
  }
  useLayoutEffect(() => {
    previousFoldedRef.current = folded;
  });
  return latchedRef.current;
}

function timelineGroupKey(group: TimelineGroup): string {
  switch (group.kind) {
    case "item":
      return group.item.kind === "user-message" && group.item.reconciliationKey
        ? group.item.reconciliationKey
        : group.item.id;
    case "activity":
      return group.id;
    case "turn":
      return group.id;
  }
}

function timelineGroupContainsAuthNeeded(group: TimelineGroup): boolean {
  switch (group.kind) {
    case "item":
      return group.item.kind === "auth-needed";
    case "activity":
      return false;
    case "turn":
      return group.groups.some(timelineGroupContainsAuthNeeded);
  }
}

function timelineGroupItemIds(group: TimelineGroup): string[] {
  switch (group.kind) {
    case "item":
      return [group.item.id];
    case "activity":
      return [
        ...(group.work?.details ?? []).flatMap(timelineGroupItemIds),
        ...group.items.map((item) => item.id),
      ];
    case "turn":
      return group.groups.flatMap(timelineGroupItemIds);
  }
}

/** The agent has moved PAST a cluster only when what follows is more agent
    progress — new activity, a settled turn, or narration. A waiting notice
    (approval pause), a pending queued message, a goal pill, or nothing at all
    do NOT advance the story, and folding on them would hide exactly the work
    the reader needs in view. */
function isAgentProgress(next: TimelineGroup | undefined): boolean {
  if (!next) {
    return false;
  }
  return (
    next.kind === "activity" ||
    next.kind === "turn" ||
    (next.kind === "item" && next.item.kind === "agent-message" && next.item.text.trim().length > 0)
  );
}

/** No item still running or streaming — the only state safe to fold live.
    Position alone is a broken proxy: a pending queued message (or any trailing
    item) can sit after the ACTIVE cluster, which must never fold mid-work. */

/** Settled activity clusters that could become nested chips under a turn. */
function foldableActivityClusterCount(groups: readonly TimelineGroup[]): number {
  let count = 0;
  for (const child of groups) {
    if (child.kind === "activity" && (child.outcome || clusterIsSettled(child))) {
      count += 1;
    }
  }
  return count;
}

/** Assistant prose inside a turn fold (mid-turn narration), joined for copy. */
function collectAgentMessageText(groups: readonly TimelineGroup[]): string {
  const parts: string[] = [];
  for (const group of groups) {
    if (group.kind === "item" && group.item.kind === "agent-message") {
      const text = group.item.text.trim();
      if (text.length > 0) {
        parts.push(text);
      }
    } else if (group.kind === "activity") {
      // Commentary folded into clusters is still the assistant's own prose.
      const nested = collectAgentMessageText(group.work?.details ?? []);
      if (nested.length > 0) {
        parts.push(nested);
      }
      for (const item of group.items) {
        const text = item.kind === "agent-message" ? item.text.trim() : "";
        if (text.length > 0) {
          parts.push(text);
        }
      }
    } else if (group.kind === "turn") {
      const nested = collectAgentMessageText(group.groups);
      if (nested.length > 0) {
        parts.push(nested);
      }
    }
  }
  return parts.join("\n\n");
}

/** Non-null turnIds projected into a turn body (activity + nested messages). */
function collectTurnIdsFromGroups(groups: readonly TimelineGroup[]): Set<string> {
  const ids = new Set<string>();
  for (const group of groups) {
    if (group.kind === "item") {
      const turnId = "turnId" in group.item ? group.item.turnId : null;
      if (typeof turnId === "string" && turnId.length > 0) {
        ids.add(turnId);
      }
    } else if (group.kind === "activity") {
      for (const nested of collectTurnIdsFromGroups(group.work?.details ?? [])) {
        ids.add(nested);
      }
      for (const item of group.items) {
        if (item.turnId) {
          ids.add(item.turnId);
        }
      }
    } else if (group.kind === "turn") {
      for (const nested of collectTurnIdsFromGroups(group.groups)) {
        ids.add(nested);
      }
    }
  }
  return ids;
}

/**
 * Settled turns lift the final agent answer out as a sibling group. Include it
 * in "Copy turn" when present so the chip copies the full assistant reply.
 * Fenced by turnId so the next turn's answer is never stolen.
 */
export function trailingAgentTextAfterTurn(
  group: TimelineGroup,
  next: TimelineGroup | undefined,
): string | undefined {
  if (group.kind !== "turn") {
    return undefined;
  }
  if (next?.kind === "item" && next.item.kind === "agent-message") {
    const turnIds = collectTurnIdsFromGroups(group.groups);
    // Degenerate body with no turnIds: do not guess — safer than lifting wrong.
    if (!turnIds.size) {
      return undefined;
    }
    if (!next.item.turnId || !turnIds.has(next.item.turnId)) {
      return undefined;
    }
    const text = next.item.text.trim();
    return text.length > 0 ? text : undefined;
  }
  return undefined;
}

function collectTurnCopyText(
  groups: readonly TimelineGroup[],
  trailingAgentText: string | undefined,
): string | undefined {
  const parts = [collectAgentMessageText(groups), trailingAgentText?.trim() ?? ""].filter(
    (part) => part.length > 0,
  );
  if (!parts.length) {
    return undefined;
  }
  return parts.join("\n\n");
}

/* --- single rows ------------------------------------------------------------ */

/**
 * Render one non-activity timeline item (chat message, status divider, goal
 * landmark, notice). Exported so the component demo draws the EXACT same rows as
 * the live app — no forked bubble/goal markup.
 */
export function TimelineRow({
  item,
  renderMessageActions,
  renderMessageText,
  onReconnect,
  renderAuthNeeded,
  resolveProviderLogo,
  onOpenSession,
  loadVideoArtifactPlayback,
}: {
  item: TimelineItem;
  renderMessageActions?: ((item: AgentMessageItem | UserMessageItem) => ReactNode) | undefined;
  renderMessageText?:
    | ((text: string, item: AgentMessageItem | UserMessageItem) => ReactNode)
    | undefined;
  onReconnect?: AuthNeededRecoveryHandler | undefined;
  /** Host-owned inline connection setup. Return undefined to use the default recovery card. */
  renderAuthNeeded?: ((item: AuthNeededItem) => ReactNode | undefined) | undefined;
  resolveProviderLogo?: ((providerDomain: string) => string | null | undefined) | undefined;
  onOpenSession?: ((sessionId: string) => void) | undefined;
  loadVideoArtifactPlayback?: VideoArtifactPlaybackLoader | undefined;
}) {
  switch (item.kind) {
    case "user-message":
      return (
        <UserMessageRow
          item={item}
          renderMessageActions={renderMessageActions}
          renderMessageText={renderMessageText}
        />
      );
    case "human-input":
      return isAgentWorkHumanInput(item) ? (
        <AgentWorkHumanInputRow item={item} />
      ) : (
        <HumanInputConversationRow item={item} />
      );
    case "agent-message":
      return (
        <AgentMessageRow
          item={item}
          renderMessageActions={renderMessageActions}
          renderMessageText={renderMessageText}
        />
      );
    case "worker-completion":
      return <WorkerCompletionRow item={item} onOpenSession={onOpenSession} />;
    case "session-status":
      return <SessionStatusRow item={item} />;
    case "goal":
      return <GoalRow item={item} />;
    case "machine-input-batch":
      return (
        <MachineInputBatchRow
          item={item}
          onOpenSession={onOpenSession}
          loadVideoArtifactPlayback={loadVideoArtifactPlayback}
        />
      );
    case "notice":
      return <NoticeRow item={item} />;
    case "context-compaction":
      return <CompactionRow item={item} />;
    case "turn-steps":
      return <TurnStepsAction steps={item} />;
    case "auth-needed":
      return (
        renderAuthNeeded?.(item) ?? (
          <AuthNeededRow
            item={item}
            onReconnect={onReconnect}
            resolveProviderLogo={resolveProviderLogo}
          />
        )
      );
    default:
      return null;
  }
}

function CompactionRow({ item }: { item: ContextCompactionItem }) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const detailsId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { title, trigger, subtitle, details, failed, wraps } = compactionPresentation(t, item);
  const pill = failed
    ? "border-og-status-failed/35 bg-og-status-failed/10 text-og-status-failed"
    : item.phase === "started"
      ? WAITING_PILL_CLASS
      : NEUTRAL_PILL;
  return (
    <div className={cn(enter && "animate-og-enter", "flex min-w-0 flex-col items-center gap-1.5")}>
      <div
        className={cn(
          "inline-flex min-w-0 max-w-full flex-col items-center gap-0.5 border px-3 py-1.5 text-og-sm",
          // A failure's recovery step may wrap on narrow screens; a full pill
          // radius would pinch its second line.
          wraps ? "rounded-og-lg" : "rounded-full",
          pill,
        )}
        role="status"
      >
        <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
          <ShrinkIcon className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">
            {title}
            {trigger ? ` · ${trigger}` : ""}
          </span>
        </span>
        {subtitle || details ? (
          <span
            className={cn(
              "min-w-0 max-w-full text-og-xs",
              wraps ? "text-balance text-center" : "inline-flex items-center gap-1",
            )}
          >
            {subtitle ? (
              <span className={cn("opacity-80", !wraps && "min-w-0 truncate")}>{subtitle}</span>
            ) : null}
            {subtitle && details && wraps ? " " : null}
            {details ? (
              <button
                type="button"
                aria-expanded={detailsOpen}
                aria-controls={detailsId}
                onClick={() => setDetailsOpen((open) => !open)}
                className={cn(
                  "inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-og-sm align-baseline font-medium underline-offset-2",
                  "hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-current/40",
                  "pointer-coarse:-my-2 pointer-coarse:px-1 pointer-coarse:py-2",
                )}
              >
                {t("messageTimeline.details")}
                <ChevronDownIcon
                  aria-hidden
                  className={cn("size-3 transition-transform", detailsOpen && "rotate-180")}
                />
              </button>
            ) : null}
          </span>
        ) : null}
      </div>
      {details ? (
        <div
          id={detailsId}
          hidden={!detailsOpen}
          data-og-compaction-details=""
          className="w-full max-w-md rounded-og-md border border-og-border bg-og-surface-1 px-3 py-2 text-left text-og-xs text-og-fg-muted"
        >
          {details.note ? <p className="mb-2">{details.note}</p> : null}
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
            {details.facts.map((fact) => (
              <Fragment key={fact.label}>
                <dt className="text-og-fg-subtle">{fact.label}</dt>
                <dd className="max-h-40 min-w-0 overflow-auto whitespace-pre-wrap break-words font-og-mono">
                  {fact.value}
                </dd>
              </Fragment>
            ))}
          </dl>
        </div>
      ) : null}
    </div>
  );
}

/** Hover-reveal clock beside the copy control (sent / finished). */
function MessageFooterTime({ occurredAt }: { occurredAt: string }) {
  const t = useOpenGeniText();
  return (
    <time
      dateTime={occurredAt}
      className={cn(
        "shrink-0 tabular-nums text-og-xs text-og-fg-subtle",
        "opacity-0 transition-opacity duration-150",
        "group-hover/copy:opacity-100 group-focus-within/copy:opacity-100 pointer-coarse:opacity-100",
      )}
    >
      {formatClockTime(t, occurredAt)}
    </time>
  );
}

/**
 * Marks a message the person spoke in a realtime voice call (or the call's
 * closing handoff), so a reader can tell it apart from a typed one. It sits
 * outside the message text, so a host's own text renderer keeps it.
 */
function UserMessageVoiceMarker({
  kind,
}: {
  kind: NonNullable<UserMessageItem["presentation"]>["kind"];
}) {
  const t = useOpenGeniText();
  return (
    <div
      data-og-user-message-voice={kind}
      className="mb-1.5 inline-flex items-center gap-1 text-og-xs font-medium text-og-fg-muted"
    >
      <AudioLinesIcon aria-hidden="true" className="size-3.5" />
      {kind === "realtime_voice_handoff"
        ? t("messageTimeline.voiceHandoff")
        : t("messageTimeline.voiceRequest")}
    </div>
  );
}

/** The full context a voice call sent with the message, closed until asked for. */
function UserMessageVoiceContext({ context }: { context: string }) {
  const t = useOpenGeniText();
  return (
    <details
      data-og-user-message-voice-context=""
      className="group mt-2 border-t border-og-border/60 pt-1.5 text-og-xs text-og-fg-muted"
    >
      <summary className="cursor-pointer select-none list-none hover:text-og-fg [&::-webkit-details-marker]:hidden">
        {t("messageTimeline.voiceContextSent")}
      </summary>
      <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-og-sm bg-og-fg/5 p-2 font-og-mono text-og-xs leading-relaxed text-og-fg-muted">
        {context}
      </pre>
    </details>
  );
}

/** `owner/name` for a repository a message attached, from its clone URL. */
function attachedRepositoryName(uri: string): string {
  try {
    const url = new URL(uri);
    const path = url.pathname.replace(/^\/+/u, "").replace(/\.git$/u, "");
    return url.hostname === "github.com" || url.hostname === "www.github.com"
      ? path
      : `${url.hostname}/${path}`;
  } catch {
    return uri;
  }
}

/**
 * The repositories a message attached to the chat (picked in the composer or
 * named in its text), so the person sees what the agent was given with it.
 */
function MessageRepositories({ resources }: { resources: readonly ResourceRef[] }) {
  const t = useOpenGeniText();
  const visible = useContext(MessageRepositoriesVisibleContext);
  // One chip per repository, however often the message carries it.
  const names = [
    ...new Set(
      resources.flatMap((resource) =>
        resource.kind === "repository" ? [attachedRepositoryName(resource.uri)] : [],
      ),
    ),
  ];
  if (!visible || names.length === 0) return null;
  return (
    <ul
      data-og-message-repositories=""
      className="m-0 flex max-w-full list-none flex-wrap justify-end gap-1.5 p-0"
    >
      {names.map((name) => (
        <li
          key={name}
          title={t("messageTimeline.attachedRepository", { repository: name })}
          className="inline-flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-og-md border border-og-border bg-og-surface-2 px-2 text-og-xs text-og-fg-muted"
        >
          <FolderGit2Icon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="sr-only">
            {t("messageTimeline.attachedRepository", { repository: name })}
          </span>
          <span aria-hidden="true" className="truncate">
            {name}
          </span>
        </li>
      ))}
    </ul>
  );
}

function UserMessageRow({
  item,
  renderMessageActions,
  renderMessageText,
}: {
  item: UserMessageItem;
  renderMessageActions?: ((item: AgentMessageItem | UserMessageItem) => ReactNode) | undefined;
  renderMessageText?:
    | ((text: string, item: AgentMessageItem | UserMessageItem) => ReactNode)
    | undefined;
}) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const deliveryFailed = item.delivery?.state === "failed";
  // Under the composer's offline queue: why a message is not sent yet.
  const waiting = item.delivery?.state === "sending" ? item.delivery.waiting : undefined;
  const resources = item.resources ?? [];
  // A send with only attachments carries a stand-in for the agent; show none.
  const text = displayedUserMessageText(t, item);
  const hasBubble = Boolean(text || (item.annotations?.length ?? 0) > 0 || item.presentation);
  return (
    <div className={cn(enter && "animate-og-enter", "flex justify-end")}>
      <div className="flex max-w-[85%] min-w-0 flex-col items-end gap-1">
        <MessageSenderSlot item={item} />
        {resources.some((resource) => resource.kind === "file") ? (
          <MessageAttachments resources={resources} className="justify-end" />
        ) : null}
        <MessageRepositories resources={resources} />
        <CopyHoverFrame
          copyText={
            text ||
            (item.annotations ?? [])
              .map((annotation) => `${annotationQuoteText(annotation)}\n${annotation.note}`)
              .join("\n\n")
          }
          label={t("messageTimeline.copyMessage")}
          className="w-fit max-w-full min-w-0"
          touchActions="tap"
          trailing={
            <>
              {renderMessageActions ? (
                <LazyPart onLoadFailure="hide">{renderMessageActions(item)}</LazyPart>
              ) : null}
              <MessageFooterTime occurredAt={item.occurredAt} />
            </>
          }
        >
          {hasBubble ? (
            <div className={MESSAGE_BUBBLE_CLASS}>
              {item.presentation ? <UserMessageVoiceMarker kind={item.presentation.kind} /> : null}
              {text ? (
                <div
                  data-og-search-item={item.id}
                  data-og-annotation-source-key={item.annotationSource?.eventId}
                >
                  {renderMessageText ? (
                    renderMessageText(text, item)
                  ) : (
                    <UserMessageBody messageId={item.id} text={text}>
                      <Markdown softLineBreaks>{text}</Markdown>
                    </UserMessageBody>
                  )}
                </div>
              ) : null}
              {(item.annotations?.length ?? 0) > 0 ? (
                <TimelineAnnotationCards
                  annotations={item.annotations ?? []}
                  className={text ? "mt-2" : undefined}
                />
              ) : null}
              {item.presentation ? (
                <UserMessageVoiceContext context={item.presentation.context} />
              ) : null}
            </div>
          ) : null}
        </CopyHoverFrame>
        {deliveryFailed ? (
          <div
            role="status"
            className="flex max-w-full flex-col items-end gap-1 px-1 text-og-xs text-og-status-failed"
          >
            <span className="flex min-w-0 items-start gap-1">
              <TriangleAlertIcon className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words">
                {item.delivery?.error || t("messageTimeline.messageNotSent")}
              </span>
            </span>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {item.delivery?.onEdit ? (
                <button
                  type="button"
                  className="font-medium text-og-status-failed underline decoration-og-status-failed/50 underline-offset-2 hover:text-og-fg"
                  onClick={item.delivery.onEdit}
                >
                  {t("messageTimeline.editMessage")}
                </button>
              ) : null}
              {item.delivery?.onRetry ? (
                <button
                  type="button"
                  className="font-medium text-og-status-failed underline decoration-og-status-failed/50 underline-offset-2 hover:text-og-fg"
                  onClick={item.delivery.onRetry}
                >
                  {t("messageTimeline.retry")}
                </button>
              ) : null}
              {item.delivery?.onRemove ? (
                <button
                  type="button"
                  className="font-medium text-og-fg-subtle underline decoration-og-border underline-offset-2 hover:text-og-fg"
                  onClick={item.delivery.onRemove}
                >
                  {t("messageTimeline.remove")}
                </button>
              ) : null}
            </div>
          </div>
        ) : waiting ? (
          <div
            role="status"
            className="flex max-w-full flex-wrap items-center justify-end gap-x-2 gap-y-1 px-1 text-og-xs text-og-fg-subtle"
          >
            <span className="flex min-w-0 items-center gap-1">
              <ClockIcon className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words">
                {waiting === "connection"
                  ? t("messageTimeline.waitingForConnection")
                  : t("messageTimeline.waitingToSend")}
              </span>
            </span>
            {item.delivery?.onRemove ? (
              <button
                type="button"
                className="font-medium text-og-fg-subtle underline decoration-og-border underline-offset-2 hover:text-og-fg"
                onClick={item.delivery.onRemove}
              >
                {t("messageTimeline.remove")}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function HumanInputConversationRow({ item }: { item: HumanInputItem }) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const multipleQuestions = Math.max(item.questions.length, item.answers.length) > 1;
  const questionNumberById = new Map(
    item.questions.map((question, index) => [question.id, index + 1]),
  );
  const settledLabel =
    item.response.outcome === "answered"
      ? t("messageTimeline.youAnswered")
      : item.response.outcome === "skipped"
        ? item.response.agentDecides
          ? t("messageTimeline.youLetTheAgentDecide")
          : t("messageTimeline.skipped")
        : item.response.outcome === "expired"
          ? t("messageTimeline.expired")
          : t("messageTimeline.cancelled");
  const copyText = humanInputConversationCopyText(t, item, settledLabel);

  return (
    <div
      className={cn(enter && "animate-og-enter", "flex w-full flex-col gap-2.5")}
      data-human-input-history={item.requestId}
    >
      <div className="flex max-w-[90%] items-start gap-3 rounded-og-lg rounded-bl-og-xs border border-og-border bg-og-surface-1 px-3.5 py-3 sm:max-w-[82%]">
        <span className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-og-md bg-og-status-waiting/10 text-og-status-waiting">
          <MessageCircleQuestionIcon aria-hidden="true" className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-og-xs font-medium text-og-fg-subtle">
            {t("messageTimeline.agentAsked")}
          </p>
          <div className="mt-1.5 space-y-3">
            {item.questions.length > 0 ? (
              item.questions.map((question, index) => (
                <div key={question.id}>
                  {question.label ? (
                    <p className="text-og-sm font-semibold text-og-fg [overflow-wrap:anywhere]">
                      {multipleQuestions ? (
                        <span className="mr-1.5 tabular-nums text-og-fg-muted">{index + 1}.</span>
                      ) : null}
                      {multipleQuestions ? " " : null}
                      {question.label}
                    </p>
                  ) : null}
                  <p
                    className={cn(
                      "text-og-md leading-6 text-og-fg [overflow-wrap:anywhere]",
                      question.label && "mt-0.5 text-og-sm text-og-fg-muted",
                    )}
                  >
                    {!question.label && multipleQuestions ? (
                      <span className="mr-1.5 tabular-nums text-og-fg-muted">{index + 1}.</span>
                    ) : null}
                    {!question.label && multipleQuestions ? " " : null}
                    <InlineMarkdown>{question.prompt}</InlineMarkdown>
                  </p>
                </div>
              ))
            ) : (
              <p className="text-og-sm text-og-fg-muted">
                {t("messageTimeline.theAgentRequestedStructuredInput")}
              </p>
            )}
          </div>
        </div>
      </div>

      <div className="flex justify-end">
        <CopyHoverFrame
          copyText={copyText}
          label={t("messageTimeline.copyAnswer")}
          className="w-fit max-w-[90%] min-w-0 sm:max-w-[82%]"
          touchActions="tap"
          trailing={<MessageFooterTime occurredAt={item.occurredAt} />}
        >
          <div className={MESSAGE_BUBBLE_CLASS}>
            <p className="text-og-xs font-medium text-og-fg-subtle">{settledLabel}</p>
            {item.response.outcome === "answered" ? (
              <div className="mt-1.5 space-y-3">
                {item.answers.length > 0 ? (
                  item.answers.map((answer, answerIndex) => (
                    <div key={answer.questionId}>
                      {multipleQuestions ? (
                        <p className="text-og-sm font-semibold text-og-fg">
                          <span className="mr-1.5 tabular-nums text-og-fg-muted">
                            {questionNumberById.get(answer.questionId) ?? answerIndex + 1}.
                          </span>{" "}
                          {answer.label}
                        </p>
                      ) : null}
                      <div className={cn("text-og-md text-og-fg", multipleQuestions && "mt-0.5")}>
                        {answer.secret ? (
                          <SecretAnswerChip
                            result={answer.secret}
                            label={secretAnswerLabel(t, answer.secret)}
                          />
                        ) : answer.values.length > 1 ? (
                          <ul className="list-disc space-y-0.5 pl-5">
                            {answer.values.map((value) => (
                              <li key={`${answer.questionId}-${value}`}>{value}</li>
                            ))}
                          </ul>
                        ) : (
                          <p>{answer.values[0] || t("messageTimeline.answered")}</p>
                        )}
                      </div>
                    </div>
                  ))
                ) : (
                  <p>{t("messageTimeline.answered")}</p>
                )}
              </div>
            ) : null}
          </div>
        </CopyHoverFrame>
      </div>
    </div>
  );
}

/**
 * A question an agent (such as a sub-session's parent) answered or skipped: one
 * quiet work row, "Asked  Target branch → main", that opens to the full
 * question and answer. Nothing sits on the person's side.
 */
function AgentWorkHumanInputRow({ item }: { item: HumanInputItem }) {
  const t = useOpenGeniText();
  const multipleQuestions = Math.max(item.questions.length, item.answers.length) > 1;
  const questionNumberById = new Map(
    item.questions.map((question, index) => [question.id, index + 1]),
  );
  const skipped = item.response.outcome === "skipped";
  const byLine = skipped ? t("messageTimeline.agentSkipped") : t("messageTimeline.agentAnswered");
  const summary = agentWorkHumanInputSummary(item, {
    answered: t("messageTimeline.answered"),
    skipped: t("messageTimeline.skipped"),
    secretSaved: (secret) => secretAnswerLabel(t, secret),
  });
  return (
    <div data-human-input-history={item.requestId} data-og-agent-answered="">
      <ActivityDisclosure
        icon={<MessageCircleQuestionIcon className="size-3.5" />}
        title={t("messageTimeline.asked")}
        preview={summary}
      >
        <div className="flex flex-col gap-3 text-og-sm leading-6">
          {item.questions.map((question, index) => (
            <div key={question.id} className="min-w-0">
              {question.label ? (
                <p className="font-medium text-og-fg [overflow-wrap:anywhere]">
                  {multipleQuestions ? (
                    <span className="mr-1.5 tabular-nums text-og-fg-muted">{index + 1}.</span>
                  ) : null}
                  {question.label}
                </p>
              ) : null}
              <p className="text-og-fg-muted [overflow-wrap:anywhere]">
                {!question.label && multipleQuestions ? (
                  <span className="mr-1.5 tabular-nums">{index + 1}.</span>
                ) : null}
                <InlineMarkdown>{question.prompt}</InlineMarkdown>
              </p>
            </div>
          ))}
          <div className="min-w-0">
            <p className="text-og-xs font-medium text-og-fg-subtle">{byLine}</p>
            {item.response.outcome === "answered" ? (
              <div className="mt-1 space-y-1.5 text-og-fg">
                {item.answers.length > 0 ? (
                  item.answers.map((answer, answerIndex) => (
                    <div key={answer.questionId} className="min-w-0 [overflow-wrap:anywhere]">
                      {multipleQuestions ? (
                        <span className="mr-1.5 tabular-nums text-og-fg-muted">
                          {questionNumberById.get(answer.questionId) ?? answerIndex + 1}.
                        </span>
                      ) : null}
                      {answer.secret ? (
                        <SecretAnswerChip
                          result={answer.secret}
                          label={secretAnswerLabel(t, answer.secret)}
                        />
                      ) : (
                        answer.values.join(", ") || t("messageTimeline.answered")
                      )}
                    </div>
                  ))
                ) : (
                  <p>{t("messageTimeline.answered")}</p>
                )}
              </div>
            ) : null}
          </div>
        </div>
      </ActivityDisclosure>
    </div>
  );
}

function humanInputConversationCopyText(
  t: OpenGeniText,
  item: HumanInputItem,
  settledLabel: string,
): string {
  const questions = item.questions
    .map(
      (question, index) =>
        `${item.questions.length > 1 ? `${index + 1}. ` : ""}${question.label || t("messageTimeline.question")}: ${question.prompt}`,
    )
    .join("\n\n");
  const questionNumberById = new Map(
    item.questions.map((question, index) => [question.id, index + 1]),
  );
  const answers = item.answers
    .map(
      (answer, index) =>
        `${
          item.questions.length > 1
            ? `${questionNumberById.get(answer.questionId) ?? index + 1}. `
            : ""
        }${answer.label}: ${
          answer.secret
            ? `${secretAnswerLabel(t, answer.secret)} (${answer.secret.reference})`
            : answer.values.join(", ") || t("messageTimeline.answered")
        }`,
    )
    .join("\n\n");
  return [questions, `${settledLabel}${answers ? `\n\n${answers}` : ""}`]
    .filter(Boolean)
    .join("\n\n");
}

function AgentMessageRow({
  item,
  renderMessageActions,
  renderMessageText,
}: {
  item: AgentMessageItem;
  renderMessageActions?: ((item: AgentMessageItem | UserMessageItem) => ReactNode) | undefined;
  renderMessageText?:
    | ((text: string, item: AgentMessageItem | UserMessageItem) => ReactNode)
    | undefined;
}) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const isLatestReply = useContext(LatestAgentMessageContext) === item.id;
  // No streaming caret: it fought the trailing block layout (inline ↔ block)
  // and snapped on exit. Live text carries the stream via tip ink.
  const body = renderMessageText ? (
    renderMessageText(item.text, item)
  ) : (
    <Markdown softLineBreaks streaming={item.streaming}>
      {item.text}
    </Markdown>
  );
  // While streaming, copy is still useful (current text) but keep chrome calm —
  // stamp only after the message finishes (occurredAt tracks completion).
  return (
    <CopyHoverFrame
      copyText={item.text}
      label={t("messageTimeline.copyMessage")}
      align="start"
      touchActions={isLatestReply ? "always" : "tap"}
      className={cn(enter && "animate-og-enter", "min-w-0 text-og-md leading-7 text-og-fg")}
      trailing={
        item.streaming ? null : (
          <>
            {renderMessageActions ? (
              <LazyPart onLoadFailure="hide">{renderMessageActions(item)}</LazyPart>
            ) : null}
            <MessageFooterTime occurredAt={item.occurredAt} />
          </>
        )
      }
    >
      <div
        data-og-wide-table-message=""
        data-og-search-item={item.id}
        data-og-annotation-source-key={item.annotationSource?.eventId}
      >
        {body}
      </div>
    </CopyHoverFrame>
  );
}

/**
 * A worker session reporting back to its manager in older history: the child's
 * completion arrived as a `user.message` carrying a `childCompletion` payload.
 * It draws as the same named agent row as every other inbound agent update:
 * the outcome and goal on the row, the report, evidence, and any paused
 * reason behind the disclosure, and a deep link into the child.
 */
type WorkerCompletionMeta = {
  title: AgentTitleParts;
  icon: ComponentType<{ className?: string }>;
  failed: boolean;
};

function workerCompletionMeta(
  t: OpenGeniText,
  item: WorkerCompletionItem,
  name: string | null,
): WorkerCompletionMeta {
  const { title, outcome } = workerCompletionPresentation(t, item, name);
  const icon =
    outcome === "failed"
      ? XCircleIcon
      : outcome === "paused"
        ? PauseCircleIcon
        : outcome === "completed"
          ? CheckCircle2Icon
          : BotIcon;
  return { title, icon, failed: outcome === "failed" };
}

function WorkerCompletionRow({
  item,
  onOpenSession,
}: {
  item: WorkerCompletionItem;
  onOpenSession?: ((sessionId: string) => void) | undefined;
}) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const identity = useAgentIdentity();
  const meta = workerCompletionMeta(t, item, identity.titleFor(item.childSessionId));
  const Icon = meta.icon;
  const details = workerCompletionSections(t, item);
  return (
    <div className={cn(enter && "animate-og-enter", "min-w-0")}>
      <AgentRow
        icon={<Icon />}
        title={meta.title}
        preview={item.goalText ? truncate(item.goalText, 240) : null}
        previewLines={2}
        sessionId={item.childSessionId}
        onOpenSession={onOpenSession ?? identity.onOpenSession}
        failed={meta.failed}
      >
        {details.length > 0 ? (
          <>
            {details.map((detail) => (
              <AgentRowSection key={detail.label} label={detail.label} muted={detail.muted}>
                {detail.value}
              </AgentRowSection>
            ))}
          </>
        ) : undefined}
      </AgentRow>
    </div>
  );
}

function SessionStatusRow({
  item,
}: {
  item: {
    status: SessionStatus;
    blocked?: true;
    archived?: true;
    occurredAt: string;
    resolvedAt?: string;
  };
}) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const status = sessionStatusItemDisplayStatus(item);
  const meta = SESSION_STATUS_META(t)[status];
  return (
    <div
      className={cn(
        enter && "animate-og-enter",
        "flex items-center gap-3 text-og-xs text-og-fg-subtle",
      )}
      role="status"
    >
      <span className="h-px flex-1 bg-og-border" />
      <span className="inline-flex items-center gap-1.5">
        {item.resolvedAt ? null : <StatusDot status={status} className="size-1" />}
        {item.resolvedAt ? t("messageTimeline.workResumed") : meta.label.toLowerCase()} ·{" "}
        {formatRelativeTime(t, item.resolvedAt ?? item.occurredAt)}
      </span>
      <span className="h-px flex-1 bg-og-border" />
    </div>
  );
}

/**
 * The per-action presentation of a goal landmark pill. Each of the six goal
 * actions reads distinctly, but the palette stays quiet — color is spent only on
 * the two states that genuinely earn it, the rest are neutral pills set apart by
 * their glyph alone:
 *
 *   completed   success      green (status-idle) check — the only "done" hue
 *   paused      attention    waiting-tinted pause — a held goal asks to resume
 *   set         a landmark   a quiet accent target — opening a fresh goal
 *   resumed     forward      neutral play — motion picking back up
 *   updated     a revision   neutral pencil — the goal text changed
 *   continuation steady on   neutral arrow — still tracking the same goal
 *
 * The pill class is the established badge convention (`text-X border-X/30
 * bg-X/10`); neutral actions reuse the surface/border tokens so a clean run of
 * landmarks stays calm rather than a row of colored chips.
 */
type GoalMeta = { label: string; pill: string; icon: ComponentType<{ className?: string }> };

const NEUTRAL_PILL = "border-og-border bg-og-surface-1 text-og-fg-muted";

// Shared production chunks can be cyclic. Resolve icon bindings during render,
// after their modules initialize, rather than permanently capturing undefined.
function goalMeta(t: OpenGeniText, action: GoalItem["action"]): GoalMeta {
  const metadata: Record<GoalItem["action"], GoalMeta> = {
    set: {
      label: t("messageTimeline.goalSet"),
      pill: "border-og-accent/30 bg-og-accent/10 text-og-accent",
      icon: TargetIcon,
    },
    updated: { label: t("messageTimeline.goalUpdated"), pill: NEUTRAL_PILL, icon: PencilLineIcon },
    completed: {
      label: t("messageTimeline.goalCompleted"),
      pill: "border-og-status-idle/30 bg-og-status-idle/10 text-og-status-idle",
      icon: CheckIcon,
    },
    paused: {
      label: t("messageTimeline.goalPaused"),
      pill: WAITING_PILL_CLASS,
      icon: PauseIcon,
    },
    resumed: { label: t("messageTimeline.goalResumed"), pill: NEUTRAL_PILL, icon: PlayIcon },
    cleared: { label: t("messageTimeline.goalCleared"), pill: NEUTRAL_PILL, icon: Trash2Icon },
    held: {
      label: t("messageTimeline.goalHeld"),
      pill: WAITING_PILL_CLASS,
      icon: PauseCircleIcon,
    },
    continuation: {
      label: t("messageTimeline.continuingTowardTheGoal"),
      pill: NEUTRAL_PILL,
      icon: ArrowRightIcon,
    },
  };
  return metadata[action];
}

/**
 * A goal landmark pill. Resolves its label, accent/tone, and glyph from
 * {@link goalMeta} so all six actions are visually distinguishable while the
 * palette stays restrained — see that table for the per-action rationale.
 */
function GoalRow({ item }: { item: GoalItem }) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const { pill, icon: Icon } = goalMeta(t, item.action);
  return (
    <div className={cn(enter && "animate-og-enter", "flex justify-center")}>
      <span
        className={cn(
          "inline-flex max-w-full items-center gap-1.5 rounded-full border px-3 py-1 text-og-sm",
          pill,
        )}
      >
        <Icon className="size-3.5 shrink-0" />
        <span className="truncate">{goalLandmarkText(t, item)}</span>
      </span>
    </div>
  );
}

function MachineInputBatchRow({
  item,
  onOpenSession,
  loadVideoArtifactPlayback,
}: {
  item: MachineInputBatchItem;
  onOpenSession?: ((sessionId: string) => void) | undefined;
  loadVideoArtifactPlayback?: VideoArtifactPlaybackLoader | undefined;
}) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const identity = useAgentIdentity();
  const label = machineInputBatchLabel(t, item.members, identity.titleFor);
  const single = item.members.length === 1 ? item.members[0]! : null;
  if (isAutomationRunBatch(item.members)) {
    return <AutomationRunRow item={item} />;
  }
  if (single?.kind === "media_generation_result" && single.result) {
    return (
      <VideoGenerationResultRow
        result={single.result}
        loadVideoArtifactPlayback={loadVideoArtifactPlayback}
      />
    );
  }
  const singleSummary = single ? cleanMachineInputSummary(single.summary) : "";
  // An agent's words live in its named row behind the pill; the pill already
  // says who it is from, so nothing repeats beneath it.
  const showCollapsedSummary =
    !item.compact &&
    single != null &&
    !isAgentMember(single) &&
    machineInputSummaryIsUseful(t, single.kind, singleSummary);

  return (
    <div className={cn(enter && "animate-og-enter", "flex flex-col items-center gap-1.5")}>
      <details
        className="group w-full max-w-full"
        data-og-machine-input-batch=""
        title={t("messageTimeline.receivedClocktime", {
          clockTime: formatClockTime(t, item.occurredAt),
        })}
      >
        <summary className="flex cursor-pointer list-none justify-center [&::-webkit-details-marker]:hidden">
          <span
            className={cn(
              "inline-flex max-w-full items-center gap-1.5 rounded-full border px-3 py-1 text-og-sm",
              NEUTRAL_PILL,
            )}
          >
            <ChevronRightIcon
              aria-hidden
              className="size-3.5 shrink-0 transition-transform group-open:rotate-90"
            />
            <span className="truncate">{label}</span>
          </span>
        </summary>
        <div className="mx-auto mt-2 w-full max-w-lg space-y-1.5 border-t border-og-border/50 pt-2">
          <p className="text-og-xs text-og-fg-subtle">
            {t("messageTimeline.received")}{" "}
            <time dateTime={item.occurredAt}>{formatClockTime(t, item.occurredAt)}</time>
          </p>
          {groupMachineInputMembers(item.members).map((group) =>
            group.kind === "agent" ? (
              <AgentMemberRow
                key={group.members[0]!.id}
                members={group.members}
                onOpenSession={onOpenSession}
              />
            ) : (
              <MachineInputRow
                key={group.member.id}
                member={group.member}
                onOpenSession={onOpenSession}
                loadVideoArtifactPlayback={loadVideoArtifactPlayback}
              />
            ),
          )}
        </div>
      </details>
      {showCollapsedSummary ? (
        <p className="max-w-lg px-3 text-center text-og-xs leading-4 text-og-fg-subtle">
          {truncate(singleSummary, 160)}
        </p>
      ) : null}
    </div>
  );
}

/**
 * An automation acted in this chat: one quiet line saying what happened,
 * above the agent's answer. Its instructions are the agent's business and
 * never shown here.
 */
function AutomationRunRow({ item }: { item: MachineInputBatchItem }) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const line = automationRunLine(t, item.members);
  const Icon = item.members.some((member) => (member.automation?.eventCount ?? 0) > 0)
    ? ZapIcon
    : CalendarClockIcon;
  const received = t("messageTimeline.receivedClocktime", {
    clockTime: formatClockTime(t, item.occurredAt),
  });
  return (
    <div
      className={cn(enter && "animate-og-enter", "flex justify-center px-3")}
      data-og-automation-run=""
    >
      <p
        className="inline-flex max-w-lg min-w-0 items-start gap-1.5 text-og-sm text-og-fg-muted"
        title={`${line}\n${received}`}
      >
        <Icon aria-hidden className="mt-[0.2em] size-3.5 shrink-0 text-og-fg-subtle" />
        <span className="line-clamp-2 text-center">{line}</span>
        <span className="sr-only">
          {" · "}
          <time dateTime={item.occurredAt}>{received}</time>
        </span>
      </p>
    </div>
  );
}

function agentMemberIcon(member: MachineInputBatchItem["members"][number]): ReactNode {
  if (member.kind === "child_terminal_result" && member.classification === "failure") {
    return <XCircleIcon />;
  }
  if (member.kind === "child_paused") return <PauseCircleIcon />;
  return <CornerDownRightIcon />;
}

/** One named row for an update sent by (or about) another agent. */
function AgentMemberRow({
  members,
  onOpenSession,
}: {
  members: MachineInputBatchItem["members"];
  onOpenSession?: ((sessionId: string) => void) | undefined;
}) {
  const t = useOpenGeniText();
  const identity = useAgentIdentity();
  const latest = members[members.length - 1]!;
  const sessionId = agentMemberSessionId(latest);
  const title = agentMemberTitle(t, latest, identity.titleFor(sessionId));
  const texts = members.map((member) => agentMemberText(t, member));
  const latestText = texts[texts.length - 1]!;
  const bodies = texts
    .map((text, index) => ({ id: members[index]!.id, body: text.body }))
    .filter((entry) => entry.body.length > 0);
  return (
    <AgentRow
      icon={agentMemberIcon(latest)}
      title={title}
      preview={latestText.preview ? truncate(latestText.preview, 320) : null}
      previewLines={2}
      meta={members.length > 1 ? `+${members.length - 1} earlier` : null}
      sessionId={sessionId}
      onOpenSession={onOpenSession ?? identity.onOpenSession}
      failed={latest.kind === "child_terminal_result" && latest.classification === "failure"}
    >
      {bodies.length > 0 ? (
        <>
          {bodies.map((entry) => (
            <AgentRowText key={entry.id}>{entry.body}</AgentRowText>
          ))}
        </>
      ) : undefined}
    </AgentRow>
  );
}

function MachineInputRow({
  member,
  onOpenSession,
  loadVideoArtifactPlayback,
}: {
  member: MachineInputBatchItem["members"][number];
  onOpenSession?: ((sessionId: string) => void) | undefined;
  loadVideoArtifactPlayback?: VideoArtifactPlaybackLoader | undefined;
}) {
  const t = useOpenGeniText();
  if (member.kind === "media_generation_result" && member.result) {
    return (
      <VideoGenerationResultRow
        result={member.result}
        loadVideoArtifactPlayback={loadVideoArtifactPlayback}
        compact
      />
    );
  }
  const source = readableMachineInputSource(member.sourceId);
  // An automation run says what happened; its summary may be its instructions.
  const automation = member.kind === "scheduled_occurrence";
  const summary = automation ? "" : cleanMachineInputSummary(member.summary);
  return (
    <div className="flex min-w-0 items-start gap-2.5">
      <span className="mt-2 size-1.5 shrink-0 rounded-full bg-og-fg-subtle" aria-hidden />
      <div className="min-w-0 flex-1">
        <span className="text-og-control font-medium text-og-fg-muted">
          {automation ? automationRunLine(t, [member]) : MACHINE_INPUT_META(t)[member.kind]}
        </span>
        {source && !automation && (
          <span className="ml-1.5 text-og-control text-og-fg-subtle">
            {t("messageTimeline.fromSource", { source })}
          </span>
        )}
        {summary ? (
          <p className="mt-0.5 whitespace-pre-wrap break-words text-og-menu leading-5 text-og-fg">
            {truncate(summary, 320)}
          </p>
        ) : null}
        <ChildSessionLink
          kind={member.kind}
          sourceId={member.sourceId}
          onOpenSession={onOpenSession}
        />
      </div>
    </div>
  );
}

function VideoGenerationResultRow({
  result,
  loadVideoArtifactPlayback,
  compact = false,
}: {
  result: MediaGenerationResult;
  loadVideoArtifactPlayback?: VideoArtifactPlaybackLoader | undefined;
  compact?: boolean | undefined;
}) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  if (result.status !== "ready") {
    return (
      <div
        className={cn(
          enter && "animate-og-enter",
          "mx-auto w-full max-w-lg rounded-og-md border border-og-status-failed/30 bg-og-status-failed/5 px-3.5 py-3",
        )}
      >
        <div className="flex items-center gap-2 text-og-sm font-medium text-og-status-failed">
          <XCircleIcon aria-hidden className="size-4" />
          {t("messageTimeline.videoGenerationFailed")}
        </div>
        <p className="mt-1 text-og-sm leading-5 text-og-fg-muted">{result.boundedPublicReason}</p>
      </div>
    );
  }
  const { receipt } = result;
  const facts = receipt.video;
  return (
    <section
      aria-label={t("messageTimeline.generatedVideo")}
      className={cn(
        enter && "animate-og-enter",
        "mx-auto w-full max-w-2xl overflow-hidden rounded-og-lg border border-og-border bg-og-surface-1 shadow-og-tw-sm",
        compact && "max-w-lg",
      )}
    >
      {loadVideoArtifactPlayback ? (
        <GeneratedVideoPlayer
          receipt={receipt}
          loadPlaybackSource={loadVideoArtifactPlayback}
          className="rounded-none border-0 shadow-none"
        />
      ) : (
        <div className="flex aspect-video items-center justify-center bg-og-surface-2 text-og-fg-subtle">
          <PlayIcon aria-hidden className="size-6" />
        </div>
      )}
      <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
        <div className="min-w-0">
          <p className="text-og-sm font-medium text-og-fg">{t("messageTimeline.generatedVideo")}</p>
          <p className="truncate text-og-xs text-og-fg-subtle">
            {facts.width}×{facts.height} · {formatVideoDuration(facts.durationSeconds)}
            {facts.hasAudio ? " · Audio" : ""}
          </p>
        </div>
        <CheckCircle2Icon
          aria-label={t("messageTimeline.ready")}
          className="size-4 shrink-0 text-og-status-idle"
        />
      </div>
    </section>
  );
}

function formatVideoDuration(seconds: number): string {
  return `${Math.round(seconds * 10) / 10}s`;
}

function NoticeRow({ item }: { item: NoticeItem }) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  if (item.allowance) return <AllowanceExhaustedRow refusal={item.allowance} />;
  if (item.sessionUsageLimit) return <SessionUsageLimitRow stop={item.sessionUsageLimit} />;
  if (item.learningRefusal) return <LearningRefusalRow refusal={item.learningRefusal} />;
  if (item.cardRequired) return <CardRequiredRow item={item} />;
  if (item.retriedAttempt) {
    // The turn's final outcome carries the failure that still matters; this
    // retried attempt stays one quiet step, its recorded text a click away.
    return (
      <details className="group text-og-sm text-og-fg-muted" role="note" data-og-retried-attempt="">
        <summary className="flex cursor-pointer list-none items-center gap-2 py-1 [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon
            aria-hidden
            className="size-3.5 transition-transform group-open:rotate-90"
          />
          <StatusDot status="failed" className="size-1" />
          <span title={new Date(item.occurredAt).toLocaleString(t.locale)}>
            {t("messageTimeline.attemptFailedRetried")}
          </span>
        </summary>
        <div className="mt-1 pl-5">
          <p className="whitespace-pre-wrap break-words">{noticeDisplayText(t, item)}</p>
          {typeof item.details?.value === "string" ? (
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-og-sm bg-og-fg/5 p-2 font-og-mono text-og-control">
              {item.details.value}
            </pre>
          ) : null}
        </div>
      </details>
    );
  }
  if (item.recordedOutcome) {
    return (
      <details
        className="group text-og-sm text-og-fg-muted"
        role="note"
        data-og-recorded-outcome="wait"
      >
        <summary className="flex cursor-pointer list-none items-center gap-2 py-1 [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon
            aria-hidden
            className="size-3.5 transition-transform group-open:rotate-90"
          />
          <span title={new Date(item.occurredAt).toLocaleString(t.locale)}>
            {recordedWaitSummary(t, item)}
          </span>
        </summary>
        <p className="mt-1 whitespace-pre-wrap break-words pl-5 text-og-fg-muted">{item.text}</p>
      </details>
    );
  }
  const presentedTone = noticeTone(item);
  const resolvedApproval = noticeIsResolvedApproval(item);
  const answeredApproval = noticeApprovalAnswered(item);
  const tone =
    presentedTone === "failed"
      ? "border-og-status-failed/35 bg-og-status-failed/10 text-og-status-failed"
      : presentedTone === "waiting"
        ? WAITING_PILL_CLASS
        : NEUTRAL_PILL;
  return (
    <div
      className={cn(
        enter && "animate-og-enter",
        "flex items-start gap-2.5 rounded-og-md border px-3.5 py-2.5 text-og-menu",
        tone,
      )}
      role="status"
    >
      {answeredApproval ? (
        <CheckIcon className="mt-0.5 size-4 shrink-0 opacity-70" aria-hidden="true" />
      ) : (
        <TriangleAlertIcon
          className={cn(
            "mt-0.5 size-4 shrink-0",
            (item.tone === "cancelled" || resolvedApproval) && "opacity-60",
          )}
          aria-hidden="true"
        />
      )}
      <div className="min-w-0 flex-1">
        <span className="whitespace-pre-wrap break-words">{noticeDisplayText(t, item)}</span>
        {item.details ? (
          <details className="mt-2 text-og-control">
            <summary className="cursor-pointer font-medium">{item.details.label}</summary>
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-og-sm bg-og-fg/5 p-2 font-og-mono">
              {typeof item.details.value === "string"
                ? item.details.value
                : JSON.stringify(item.details.value, null, 2)}
            </pre>
          </details>
        ) : null}
      </div>
      {item.action ? (
        <a
          className="shrink-0 rounded-og-sm border border-current/25 px-2 py-1 text-og-control font-medium hover:bg-current/10"
          href={item.action.url}
          rel="noreferrer"
          target="_blank"
        >
          {item.action.label}
        </a>
      ) : null}
    </div>
  );
}

/**
 * "Waited for 2 agents · 3m 5s" once later input ended the wait, otherwise
 * "Waiting for 2 agents · since 10:32" (with the date on a later day). The
 * reason stays behind the disclosure.
 */
function recordedWaitSummary(t: OpenGeniText, item: NoticeItem): ReactNode {
  const agents = item.waitingAgents ?? 0;
  const waitedMs = item.waitEndedAt
    ? durationBetween(item.occurredAt, item.waitEndedAt)
    : undefined;
  if (waitedMs !== undefined) {
    return withSlot(
      agents > 0
        ? t("timeline.noticePresentation.waitedForAgentsElapsed", { count: agents, elapsed: SLOT })
        : t("timeline.noticePresentation.waitedElapsed", { elapsed: SLOT }),
      <time dateTime={`PT${Math.floor(waitedMs / 1000)}S`}>{formatElapsed(t, waitedMs)}</time>,
    );
  }
  // An open wait is historical once its day has passed; keep its date visible.
  const started = new Date(item.occurredAt);
  const sameDay = started.toDateString() === new Date().toDateString();
  const text = item.waitEndedAt
    ? agents > 0
      ? t("timeline.noticePresentation.waitedForAgentsSince", { count: agents, since: SLOT })
      : t("timeline.noticePresentation.waitedSince", { since: SLOT })
    : agents > 0
      ? t("timeline.noticePresentation.waitingForAgentsSince", { count: agents, since: SLOT })
      : t("timeline.noticePresentation.waitingSince", { since: SLOT });
  return withSlot(
    text,
    <time dateTime={item.occurredAt}>
      {sameDay
        ? formatClockTime(t, item.occurredAt)
        : started.toLocaleString(t.locale, { dateStyle: "medium", timeStyle: "short" })}
    </time>,
  );
}

/** Marks where a rendered element goes inside translated text. */
const SLOT = "\u0000";

function withSlot(text: string, node: ReactNode): ReactNode {
  const at = text.indexOf(SLOT);
  if (at < 0) {
    return (
      <>
        {text} {node}
      </>
    );
  }
  return (
    <>
      {text.slice(0, at)}
      {node}
      {text.slice(at + SLOT.length)}
    </>
  );
}
