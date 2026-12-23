import type {
  AgentMessageItem,
  AuthNeededItem,
  TimelineAnnotationSourceDescriptor,
  TimelineItem,
  TimelineLivePause,
  UserMessageItem,
} from "@opengeni/react/session";
import type { AgentSignals } from "@opengeni/react/session-agents-model";
import type {
  TurnSummaryFacetConfiguration,
  TurnSummaryLiveMarkState,
} from "@opengeni/react/timeline-model";
import type { DraftTimelineAnnotation, SessionEvent, SessionStatus } from "@opengeni/sdk";
import type { MutableRefObject, ReactNode } from "react";
import type { StyleProp, TextStyle, ViewStyle } from "react-native";
import type { NativeActivityOptions } from "../activity";
import type { AnnotationReveal } from "../annotations";
import { SIGNAL_SHADOW_ROOM_PX } from "../session-signals";
import { MIN_TOUCH_TARGET } from "../touch-target";
import type { PreparingProps } from "../turn";

/** Room kept above a focused card field, so its label and card stay in view. */
export const INLINE_INPUT_CONTEXT_PX = 96;

/**
 * How long a focused card field waits for a software keyboard before it is
 * revealed above the floating lane alone (a hardware keyboard shows none).
 */
export const INLINE_KEYBOARD_SETTLE_MS = 400;

/* ----------------------------------------------------------------------------
   Native MessageTimeline: the web MessageTimeline (components/message-timeline)
   in its rolling readable-turn configuration, drawn with native primitives.
   Grouping, fold defaults, statuses and facets come from the shared model.
   -------------------------------------------------------------------------- */

export type NativeMarkdownRenderer = (
  text: string,
  options: {
    tone: "body" | "muted";
    streaming?: boolean | undefined;
    /** Overrides the body text style, for Markdown inside compact card chrome. */
    textStyle?: TextStyle | undefined;
  },
) => ReactNode;

/** Start fetching older history this far before the reader reaches the top. */
export const OLDER_HISTORY_PREFETCH_PX = 600;

/** The vertical gap between top-level rows (the scroll content's `gap`). */
export const ROW_GAP_PX = 20;

/**
 * The floating lane over the conversation's bottom edge: the host's status
 * chips on the left and the jump buttons on the right float in it, over the
 * messages, and never take a row of their own. The content always keeps this
 * much room at its end, so at the bottom the last row clears them, and chips
 * or buttons coming and going never move the conversation.
 */
export const FLOATING_LANE_PX = 44;

/**
 * The floating chips' gap above the composer: the 8pt they had as a row in
 * it, so floating never lifts them. The lane keeps `SIGNAL_SHADOW_ROOM_PX`
 * under them, so it sits the rest above `overlayInsetBottom` (the composer's
 * surface, when nothing else is above it).
 */
export const FLOATING_CHIPS_GAP_PX = 8;

export const LANE_LIFT_PX = FLOATING_CHIPS_GAP_PX - SIGNAL_SHADOW_ROOM_PX;

/** A jump button's visible circle; `hitSlop` makes it a 44pt target. */
export const NAV_BUTTON_PX = 32;

/** The jump buttons' distance from the right edge. */
export const NAV_EDGE_PX = 12;

/** Between stacked jump buttons: their 44pt targets meet edge to edge. */
export const NAV_STACK_GAP_PX = MIN_TOUCH_TARGET - NAV_BUTTON_PX;

export interface NativeMessageTimelineProps extends NativeActivityOptions {
  /** Projected items (preferred) or raw durable events. */
  items?: TimelineItem[] | undefined;
  events?: SessionEvent[] | undefined;
  status?: SessionStatus | null | undefined;
  /**
   * The session's live Pause (`timelineLivePause(session.effectiveControl)`).
   * A turn still open under a pause reads "Paused" with its clock stopped.
   */
  pause?: TimelineLivePause | null | undefined;
  facets?: TurnSummaryFacetConfiguration | undefined;
  /**
   * Show how the agent works on each turn row. Defaults to true. With `false`
   * a row is only its plain status ("Working · 8s", "Worked for 8s"): no live
   * step under it and no step facets (yours included). The steps stay behind
   * the row for anyone who opens it. An object reads only its `turnDetail`
   * switch. `NativeSessionScreen` passes its own `agentSignals` here.
   */
  agentSignals?: AgentSignals | undefined;
  /**
   * Your own mark (a small animated logo or mascot) at the leading edge of the
   * live "Working" / "Waiting" / "Paused" row. Called with the row's state
   * while the turn is live, and no longer once it settles. Draw it about the
   * row's height (20pt); it is hidden from screen readers, so the row's words
   * still say what is happening. Default: nothing.
   */
  renderLiveMark?: ((state: TurnSummaryLiveMarkState) => ReactNode) | undefined;
  renderMarkdown?: NativeMarkdownRenderer | undefined;
  /** Replace the preparing visual (the web orb) — e.g. a product character. */
  renderPreparing?: ((props: PreparingProps) => ReactNode) | undefined;
  /** Extra actions beside copy under a message (feedback, share, …). */
  renderMessageActions?: ((item: AgentMessageItem | UserMessageItem) => ReactNode) | undefined;
  /** Files sent with a user message, shown above its bubble (images as previews). */
  renderUserAttachments?: ((item: UserMessageItem) => ReactNode) | undefined;
  /**
   * Draw a connection request (an agent asking the person to connect an
   * account, or a lapsed connection). Return undefined for the default row.
   * `NativeSessionScreen` supplies the in-chat connect cards.
   */
  renderAuthNeeded?: ((item: AuthNeededItem) => ReactNode) | undefined;
  onCopy?: ((text: string) => void) | undefined;
  /** Rendered after the last group (pending questions, approvals, errors). */
  trailing?: ReactNode;
  /**
   * Drawn when the conversation has nothing in it. `NativeSessionScreen` draws
   * a built-in "Start a conversation" when this is left out; pass `null` for none.
   */
  emptyState?: ReactNode;
  header?: ReactNode;
  /**
   * Older durable history exists before the loaded window. When the reader
   * scrolls near the top (or the loaded window doesn't fill the screen), the
   * timeline calls `onLoadOlder` and keeps the reader's place as rows arrive.
   */
  hasOlder?: boolean | undefined;
  loadingOlder?: boolean | undefined;
  onLoadOlder?: (() => unknown) | undefined;
  /**
   * A durable event sequence to open on (an inbox item's or a notification's
   * moment): the timeline loads older history until it holds that moment,
   * then lands on its row, or the nearest row before it, once.
   */
  focusSequence?: number | null | undefined;
  /**
   * The newest event sequence these items reflect. `onNewestInView` reports
   * it back once the timeline has laid those items out.
   */
  throughSequence?: number | undefined;
  /**
   * Whether the newest messages are in view, reported after the layout or
   * scroll that measured it: true each time they are (their end, the latest
   * answer where the timeline keeps it, or a landing on the newest row),
   * false once when they leave. `throughSequence` is the one the measured
   * layout was rendered with (null if the host sets none), never one whose
   * rows have not been laid out yet, so a host can count exactly that much
   * as shown and what arrives off screen as not yet seen.
   */
  onNewestInView?: ((inView: boolean, throughSequence: number | null) => void) | undefined;
  contentInsetTop?: number | undefined;
  contentInsetBottom?: number | undefined;
  /** Height of host chrome floating over the timeline's bottom edge (a floating composer). */
  overlayInsetBottom?: number | undefined;
  /**
   * Small controls floating at the bottom-left of the conversation, beside its
   * jump buttons, over the messages (the session's Goal and agents chips).
   * They take no row: the content's bottom inset already clears them.
   */
  floatingLeading?: ReactNode;
  /**
   * Fade the conversation into the page color just above `overlayInsetBottom`
   * (the iOS scroll-edge effect of a glass composer), drawn under the floating
   * chips and jump buttons so it never dims them. The composer then leaves its
   * own fade off (`SessionComposer`'s `scrollEdge={false}`).
   */
  overlayScrollEdge?: boolean | undefined;
  /**
   * Changes whenever the viewer sends, so the timeline can bring the new
   * message into view. `NativeSessionScreen` supplies this for its composer.
   */
  followLatestSignal?: number | undefined;
  /**
   * Return to the latest message on the viewer's own send. Defaults to true.
   * Set false to keep their reading position without disabling live following
   * or Jump to latest.
   */
  followOwnSend?: boolean | undefined;
  /**
   * Called when the reader starts dragging the conversation. The session
   * screen folds a pinned approval card here so the history it covered can
   * be read.
   */
  onReaderScrollStart?: (() => void) | undefined;
  /**
   * Add note on selected message text (iOS): receives the quote as a draft
   * annotation, as the web timeline's selection popover does.
   */
  onAnnotate?: ((annotation: DraftTimelineAnnotation) => void) | undefined;
  /** The draft's annotations, marked on the messages they quote. */
  draftAnnotations?: readonly DraftTimelineAnnotation[] | undefined;
  /** A draft marker was tapped: review that annotation. */
  onDraftAnnotationSelect?: ((id: string) => void) | undefined;
  /** Receives a function that scrolls a quoted message into view and highlights it. */
  annotationRevealRef?: MutableRefObject<AnnotationReveal | null> | undefined;
  style?: StyleProp<ViewStyle>;
}

/** Each message's annotation source, by source key (its durable event id). */
export function annotationSources(
  items: readonly TimelineItem[],
): Map<string, TimelineAnnotationSourceDescriptor> {
  const sources = new Map<string, TimelineAnnotationSourceDescriptor>();
  for (const item of items) {
    if (item.kind !== "user-message" && item.kind !== "agent-message") continue;
    const source = item.annotationSource;
    if (source) sources.set(source.eventId, source);
  }
  return sources;
}
